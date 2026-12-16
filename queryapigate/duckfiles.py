"""What a DuckDB connection may read (BACKLOG #75): its `allowed_paths`, enforced by DuckDB itself.

A DuckDB connection can read files straight from SQL - `read_parquet('s3://sales/2026/*.parquet')`,
`FROM 'https://data.example.com/prices.csv'` - so the question is never "can it", but "which". Rather than parse the
SQL for every way DuckDB has of reading a file, each connection is locked as it opens:

- `allowed_paths` become DuckDB's `allowed_directories` (entries ending in `/`) and `allowed_paths` (exact files);
- `enable_external_access` is turned off, so nothing else - no other file, URL, `ATTACH` or `COPY` target - is
  reachable, and extensions can't be installed or loaded;
- `lock_configuration` stops a query from changing any of it back.

With no `allowed_paths`, a connection reads no files at all: only its own database. A connection that reads remote
files may also read the CA bundle that verifies their servers (CA_BUNDLES, and SSL_CERT_FILE's): DuckDB 2.0 reads it
under the same rules, and without it no TLS read succeeds.

HTTP(S) entries must name files, never prefixes: a web server resolves `..` in a URL path, and DuckDB compares the
URL as written, so `https://host/public/../private/x` would pass a `https://host/public/` prefix. Object storage
(`s3://`, `gs://`, `r2://`) and local folders take prefixes. A bucket prefix is still only a second lock: an
S3-compatible server could resolve `..` in a key too, so the credentials' own permissions are the real boundary.

An object's URL can also carry settings - `s3://sales/x.parquet?s3_endpoint=other.example` - and DuckDB then asks that
host, whatever the connection's own is: any address this server can reach, for a path still under an allowed prefix.
It has a setting that turns this off, and wildcards with it, so refuse_rerouted() refuses a `?` in what a statement
reads instead - and a `..`, which the HTTP client resolves after DuckDB has compared the prefix.

Credentials for object storage reuse the connection's `user` (access key id) and `password` (secret), so the secret
is masked, encrypted at rest and `${VAR}`-capable like any password. `views` ({name: SELECT ...}) are created as
temporary views on each new connection, giving the schema browser and `allowed_tables` names to work with.

Connections over files - `database: ":memory:"` - with the same settings are connections to one DuckDB
(`memory_database()`), as connections to one database file are. Each DuckDB has its own memory limit (80% of the
machine's, unless QUERYAPIGATE_DUCKDB_MEMORY_LIMIT is set), a thread per core and a cache of the files it has read: one
per pooled connection let eight of them ask for over six times the machine's memory.
"""
import atexit
import functools
import hashlib
import hmac
import json
import logging
import os
import re
import tempfile
import threading
import uuid

from . import config, scope
from .errors import ApiError

REMOTE_SCHEMES = ('s3://', 'gs://', 'gcs://', 'r2://', 'http://', 'https://')
_HTTP = ('http://', 'https://')
STORAGE_TYPES = ('s3', 'gcs', 'r2')
_VIEW_NAME_RE = re.compile(r'^[A-Za-z_][A-Za-z0-9_]{0,62}$')
_SECRET_OPTIONS = {'region': 'REGION', 'endpoint': 'ENDPOINT', 'url_style': 'URL_STYLE', 'account_id': 'ACCOUNT_ID'}


_DENIED_RE = re.compile(r'Cannot access (?:file|directory) "([^"]+)"')


def not_allowed(error):
    """DuckDB's refusal of a path outside allowed_paths, as a clear 403 rather than a failed query."""
    match = _DENIED_RE.search(str(error))
    what = f"'{match.group(1)}'" if match else 'that file'
    return ApiError(f"This connection may not read {what} - it isn't under the connection's allowed_paths", 403,
                    code='path_not_allowed')


def _invalid(message):
    return ApiError(message, code='invalid_body')


def validate(details):
    """Check a DuckDB connection's file-access fields; raises ApiError(invalid_body) naming the problem."""
    paths = details.get('allowed_paths')
    if paths is not None:
        if not isinstance(paths, list) or not all(isinstance(p, str) and p.strip() for p in paths):
            raise _invalid('allowed_paths must be a list of paths or URLs')
        for path in paths:
            segments = path.replace('\\', '/').split('/')
            if '..' in segments or '*' in path or ('?' in path and not path.startswith(_HTTP)):
                raise _invalid(f"allowed_paths entry '{path}' can't contain '..' segments or wildcards")
            if not path.startswith(REMOTE_SCHEMES) and not os.path.isabs(path):
                raise _invalid(f"allowed_paths entry '{path}' must be an absolute path (or an s3://, gs://, r2:// or "
                               'http(s):// address) - DuckDB checks a path as the SQL writes it, so a relative one '
                               'would never match')
            if path.startswith(_HTTP) and path.endswith('/'):
                raise _invalid(f"allowed_paths entry '{path}' must name a file: a web server resolves '..' in a URL, "
                               'so an HTTP prefix would not stop a request outside it')
    views = details.get('views')
    if views is not None:
        if not isinstance(views, dict) or not all(isinstance(sql, str) and sql.strip() for sql in views.values()):
            raise _invalid('views must be an object of {name: SELECT statement}')
        for name in views:
            if not _VIEW_NAME_RE.match(name):
                raise _invalid(f"view name '{name}' must be letters, digits and '_', starting with a letter or '_'")
    storage = details.get('storage')
    if storage is not None and storage not in STORAGE_TYPES:
        raise _invalid(f"storage must be one of: {', '.join(STORAGE_TYPES)}")
    for flag in ('use_ssl', 'auto_views'):
        if flag in details and not isinstance(details[flag], bool):
            raise _invalid(f'{flag} must be true or false')


def _resolve_local(path):
    if path.startswith(REMOTE_SCHEMES):
        return path
    resolved = os.path.normpath(path)
    return resolved + os.sep if path.endswith(('/', os.sep)) else resolved


def is_remote(details):
    return any(p.startswith(REMOTE_SCHEMES) for p in details.get('allowed_paths') or [])


def _quote(value):
    return "'" + str(value).replace("'", "''") + "'"


def _load_httpfs(conn):
    try:
        conn.execute('LOAD httpfs')
        return
    except Exception:
        pass
    try:
        conn.execute('INSTALL httpfs')
        conn.execute('LOAD httpfs')
    except Exception as error:
        raise ApiError("Reading s3://, gs://, r2:// or http(s):// files needs DuckDB's httpfs extension, which isn't "
                       f'installed and could not be downloaded: {str(error).splitlines()[0]}', 500,
                       code='connection_misconfigured') from None


def _create_secret(conn, details):
    storage = details.get('storage') or 's3'
    parts = [f'TYPE {storage}', f"KEY_ID {_quote(details['user'])}", f"SECRET {_quote(details.get('password') or '')}"]
    for key, name in _SECRET_OPTIONS.items():
        if details.get(key) not in (None, ''):
            parts.append(f'{name} {_quote(details[key])}')
    if 'use_ssl' in details:
        parts.append(f"USE_SSL {'true' if details['use_ssl'] else 'false'}")
    conn.execute(f"CREATE OR REPLACE SECRET queryapigate_storage ({', '.join(parts)})")


# ---- one DuckDB for a connection's sessions ----

_NAME_KEY = os.urandom(32)  # a name is made from a connection's settings, its password among them: nothing to guess by
_replaced: dict[str, int] = {}  # how many times a database was replaced, after an error broke it


def _memory_key(details, read_only):
    # the workspace too (ADR 0023): two workspaces' connections with the same settings are two databases
    blob = json.dumps([scope.current(), details, bool(read_only)], sort_keys=True, default=str).encode()
    return hmac.new(_NAME_KEY, blob, hashlib.sha256).hexdigest()


def memory_database(details, read_only):
    """The name of the in-memory DuckDB that connections with exactly these settings share, in one workspace. DuckDB
    opens it with the first connection and drops it with the last; changed settings are another name, so another
    DuckDB. Sessions that may write have their own, as they have their own pool: a table or macro one makes is never in
    a reader's."""
    key = _memory_key(details, read_only)
    return f':memory:queryapigate-{key}-{_replaced.get(key, 0)}'


def replace_memory_database(details, read_only, broken):
    """After a fatal error DuckDB refuses everything on that database until its last connection is closed - which, on
    a busy server, may be never. The next connection opens a fresh one instead; `broken` is the name that failed, so
    that connections finding it broken at once replace it once."""
    with _fingerprints_lock:
        if memory_database(details, read_only) == broken:
            key = _memory_key(details, read_only)
            _replaced[key] = _replaced.get(key, 0) + 1


# ---- memory, and spilling to disk ----

_spill_roots: dict[int, str] = {}  # by process: a forked worker makes its own
_spill_lock = threading.Lock()


def _remove_if_empty(folder):
    try:
        os.rmdir(folder)
    except OSError:
        pass


def _spill_directory():
    """A folder for one DuckDB to spill to, which DuckDB makes when it first needs it and removes when it closes - or
    None where nothing can be written. One each, in a folder only this process's user can open: DuckDB lets a locked
    connection read its own temporary folder, so another's must not be in it."""
    pid = os.getpid()
    with _spill_lock:
        root = _spill_roots.get(pid)
        if root is None or not os.path.isdir(root):
            try:
                root = tempfile.mkdtemp(prefix='queryapigate-duckdb-')
            except OSError as error:
                logging.getLogger('queryapigate').warning(
                    'DuckDB has nowhere to spill to, so a query that needs more memory than its limit will fail: %s. '
                    'Set TMPDIR to a folder the server can write to.', error)
                return None
            _spill_roots[pid] = root
            atexit.register(_remove_if_empty, root)
    return os.path.join(root, uuid.uuid4().hex)


def set_resources(conn):
    """Before an in-memory DuckDB is locked: its memory limit, and where it spills what doesn't fit. DuckDB's own
    choice of folder is `.tmp` in the working directory, which the Docker image's user can't write to."""
    set_memory_limit(conn)
    folder = _spill_directory()
    if folder:
        conn.execute(f'SET temp_directory = {_quote(folder)}')


def set_memory_limit(conn):
    limit = config.duckdb_memory_limit()
    if limit:
        conn.execute(f'SET memory_limit = {_quote(limit)}')


# DuckDB keeps settings and secrets per database, not per connection: every connection this process opens to the same
# file shares them. So a file is locked once, by the first connection to it, and a later connection to the same file
# must want exactly the same - or it would silently get the first one's paths and credentials.
_fingerprints: dict[str, str] = {}
_fingerprints_lock = threading.Lock()


def _fingerprint(details):
    access = {k: details.get(k) for k in ('allowed_paths', 'user', 'password', 'storage', *_SECRET_OPTIONS, 'use_ssl')}
    return hashlib.sha256(json.dumps(access, sort_keys=True, default=str).encode()).hexdigest()


def lock_down(conn, details):
    """Set up a freshly opened DuckDB connection - credentials, views - then restrict it to its allowed_paths."""
    database = details.get('database')
    in_file = database != ':memory:'
    with _fingerprints_lock:
        locked = conn.execute("SELECT current_setting('lock_configuration')").fetchone()[0]
        if locked:  # an in-memory one is shared only by connections with the same settings: memory_database()
            if in_file and _fingerprints.get(database) != _fingerprint(details):
                raise ApiError(f"Another connection to '{database}' on this server has different allowed_paths or "
                               "storage credentials - DuckDB shares them per database file, so connections to the "
                               'same file must agree', 500, code='connection_misconfigured')
        else:
            _configure(conn, details)
            if in_file:
                _fingerprints[database] = _fingerprint(details)
    written = details.get('views') or {}
    automatic = auto_views(conn, details) if details.get('auto_views') else {}
    for name, sql in automatic.items():  # a file that can't be read loses its view, not the whole connection
        if name in written:  # a view written by hand wins
            continue
        try:
            conn.execute(f'CREATE OR REPLACE TEMP VIEW "{name}" AS {sql}')
        except Exception as error:
            logging.getLogger('queryapigate').warning('auto_views: skipped %s: %s', name, str(error).splitlines()[0])
    for name, sql in written.items():  # temporary views belong to each connection
        try:
            conn.execute(f'CREATE OR REPLACE TEMP VIEW "{name}" AS {sql}')
        except ApiError:
            raise
        except Exception as error:
            if 'Permission Error' in str(error):
                raise not_allowed(error) from None
            raise ApiError(f"View '{name}' could not be created: {str(error).splitlines()[0]}", 500,
                           code='connection_misconfigured') from None


MIN_DUCKDB = (1, 2)  # allowed_directories / allowed_paths, which every connection is locked with, arrived in 1.2


def require_supported_duckdb():
    """Refuse a DuckDB too old to be locked down - with what to do, not DuckDB's own 'unrecognized configuration
    parameter'. pyproject.toml asks for it too; this is for an install whose DuckDB was pinned by something else."""
    import duckdb
    found = tuple(int(part) for part in re.findall(r'\d+', duckdb.__version__)[:2])
    if found < MIN_DUCKDB:
        raise ApiError(f"DuckDB connections need DuckDB {'.'.join(map(str, MIN_DUCKDB))} or later, and "
                       f"{duckdb.__version__} is installed - run `pip install -U 'duckdb>=1.2'`", 500,
                       code='driver_missing')


# DuckDB 2.0 reads the CA bundle that verifies an HTTPS server - a web file's, and S3's, GCS's and R2's alike - through
# the same file-access rules the lock-down below restricts, so a locked connection could reach no TLS server at all
# ("Cannot read a CA certificate bundle"). These are the places DuckDB looks, in its order; the ones that exist are
# allowed to a connection that reads remote files. Earlier DuckDBs read the bundle regardless, and don't mind.
CA_BUNDLES = ('/etc/ssl/certs/ca-certificates.crt', '/etc/pki/ca-trust/extracted/pem/tls-ca-bundle.pem',
              '/etc/pki/tls/certs/ca-bundle.crt', '/etc/ssl/ca-bundle.pem', '/etc/ssl/cert.pem')


def _ca_files(conn):
    """The certificate files a connection reading remote files must be able to read: the system's CA bundle and, when
    SSL_CERT_FILE names one - a private CA's, for an S3-compatible store inside the network - that file, made DuckDB's
    ca_cert_file (DuckDB ignores SSL_CERT_FILE itself). They hold public certificates only."""
    files = [path for path in CA_BUNDLES if os.path.isfile(path)]
    custom = os.environ.get('SSL_CERT_FILE')
    if custom and os.path.isfile(custom):
        custom = os.path.abspath(custom)
        conn.execute(f'SET ca_cert_file = {_quote(custom)}')
        files.append(custom)
    return files


def _configure(conn, details):
    require_supported_duckdb()
    if details.get('database') == ':memory:':
        set_resources(conn)
    else:  # a database file spills beside itself, where DuckDB is already writing
        set_memory_limit(conn)
    paths = [_resolve_local(p) for p in details.get('allowed_paths') or []]
    conn.execute('SET allow_persistent_secrets = false')  # never the host's own ~/.duckdb secrets
    certificates = []
    if is_remote(details):
        _load_httpfs(conn)
        if details.get('user'):
            _create_secret(conn, details)
        certificates = _ca_files(conn)
    directories = [p for p in paths if p.endswith(('/', os.sep))]
    files = [p for p in paths if not p.endswith(('/', os.sep))] + [c for c in certificates if c not in paths]
    conn.execute(f"SET allowed_directories = [{', '.join(_quote(p) for p in directories)}]")
    conn.execute(f"SET allowed_paths = [{', '.join(_quote(p) for p in files)}]")
    conn.execute('SET autoinstall_known_extensions = false')
    conn.execute('SET autoload_known_extensions = false')
    conn.execute('SET enable_external_access = false')
    conn.execute('SET lock_configuration = true')


# ---- a URL that names its own server ----

# In DuckDB's own list of the folders it allows, where it may have taken one for a path under the current folder
_OBJECT_STORE_RE = re.compile(r'(?:^|/)(?:s3|gs|gcs|r2):/', re.I)
# Table functions that open nothing their arguments name
_OPENS_NOTHING_RE = re.compile(r'(?:range|generate_series|unnest|repeat|repeat_row|json_each|json_tree|summary'
                               r'|duckdb_\w+|pragma_\w+|test_all_types|icu_calendar_names)')
# ... and those that run SQL given as text, or encoded: what it reads can't be seen here
_RUNS_TEXT = frozenset({'query', 'json_execute_serialized_sql', 'from_substrait', 'from_substrait_json'})
# What a path may be put together with: none of them makes a `?` out of text that has none, as chr(63) does
_PLAIN = frozenset({'||', 'concat', 'concat_ws', 'list_value', 'array_value', 'struct_pack', 'row', 'map', '-', '+',
                    'strftime', 'now', 'today', 'current_date', 'get_current_timestamp', 'current_timestamp',
                    'date_trunc', 'year', 'month', 'day', 'lpad', 'lower', 'upper', 'to_days', 'to_months', 'to_hours'})
_FILE_FUNCTION_RE = re.compile(r'\b(?:read_\w+|parquet_\w+|\w+_scan|glob|sniff_csv|query|query_table|json_execute\w*'
                               r'|from_substrait\w*)\s*\(', re.I)
# What the check below must refuse, or it can't read what this DuckDB's parser gives: 2.0 changed the shape of it
_KNOWN_REROUTES = ("SELECT * FROM read_text('s3://b/x?y')", "SELECT * FROM 's3://b/x?y'",
                   "SELECT * FROM read_text(['s3://b/a', 's3://b/' || lower('x?y')])",
                   "SELECT (SELECT max(content) FROM read_text('s3://b/../y'::VARCHAR))")
_REROUTED = ("This connection reads object storage, so a path in its SQL is text and parameters joined together, with "
             "no '?' (DuckDB reads settings after one, the server to ask among them) and no '..': {}")


def _refuse(what):
    raise ApiError(_REROUTED.format(what), 403, code='path_not_allowed')


def _strays(text):
    """Whether a piece of a path could take it elsewhere: by a `?`, or by a `..`, which the HTTP client resolves before
    it asks - out of the prefix that DuckDB compared. Two pieces make one when the first ends in a dot: refused too,
    where `.parquet`, which starts with one, is what most paths end in."""
    return '?' in text or '..' in text or text.endswith('.')


def _plain_text(value):
    """What a constant of a parsed statement says, however deep in a list or a struct."""
    if isinstance(value, dict):
        return [text for item in value.values() for text in _plain_text(item)]
    if isinstance(value, list):
        return [text for item in value for text in _plain_text(item)]
    return [value] if isinstance(value, str) else []


def _arguments(function):
    """A function's arguments in a parsed statement: `children`, and from DuckDB 2.0 each under `expression`."""
    return [*(function.get('children') or []),
            *(argument['expression'] for argument in function.get('arguments') or [])]


def _constant(node):
    """The texts a constant holds: `value`, and from DuckDB 2.0 `literal`."""
    if 'value' not in node and 'literal' not in node:
        _refuse("what one here says can't be told")
    return _plain_text((node.get('value') or {}).get('value')) + _plain_text((node.get('literal') or {}).get('text'))


def _path_parameters(tree):
    """The parameters (DuckDB's own numbers for them) a parsed statement puts in what it reads - refusing a path that
    has a `?`, or could be given one by something other than a parameter."""
    found = set()

    def path(node):
        if isinstance(node, list):
            for item in node:
                path(item)
            return
        kind = node.get('class')
        if kind == 'CONSTANT':
            if any(_strays(text) for text in _constant(node)):
                _refuse('one here has')
        elif kind == 'PARAMETER':
            found.add(str(node.get('identifier')))
        elif kind == 'CAST':
            path(node['child'])
        elif kind == 'FUNCTION' and str(node.get('function_name')).lower() in _PLAIN:
            path(_arguments(node))
        else:
            _refuse(f"{node.get('function_name') or kind or 'an expression'} isn't one of the ways to make one")

    def walk(node):
        if isinstance(node, list):
            for item in node:
                walk(item)
            return
        if not isinstance(node, dict):
            return
        if any(_strays(str(node.get(part) or '')) for part in ('catalog_name', 'schema_name', 'table_name')):
            _refuse('one here has')
        if node.get('type') == 'TABLE_FUNCTION':
            function = node.get('function') or {}
            name = str(function.get('function_name')).lower()
            if name in _RUNS_TEXT:
                _refuse(f'{name}() runs SQL of its own')
            if not _OPENS_NOTHING_RE.fullmatch(name):
                for argument in _arguments(function):
                    if not (argument.get('type') == 'COMPARE_EQUAL'  # an option: delim = '?', never a path
                            and (argument.get('left') or {}).get('class') == 'COLUMN_REF'):
                        path(argument)
        for value in node.values():
            walk(value)
    walk(tree)
    return frozenset(found)


@functools.lru_cache(maxsize=512)
def _checked(sql, parse):
    """_path_parameters() of a statement - through the query in it, for one DuckDB writes out only that part of."""
    from . import sqltext
    tree = parse(sql)
    if tree is not None:
        return _path_parameters(tree)
    masked = sqltext.literals_re('duckdb').sub(lambda m: ' ' * len(m.group(0)), sql)  # positions kept
    start = re.search(r'\b(?:with|select|from|values)\b', masked, re.I)
    head = sql[:start.start()] if start else sql
    def strays(text):
        return any(_strays(m.group(0)[:-1]) for m in sqltext.literals_re('duckdb').finditer(text)
                   if not sqltext.is_comment(m.group(0)))
    if strays(head):
        _refuse('one here has')
    tree = parse(sql[start.start():]) if start else None
    if tree is not None:
        before = masked[:start.start()].count('?')  # parameters in the part DuckDB didn't number
        return frozenset(str(int(number) + before) if number.isdigit() else number
                         for number in _path_parameters(tree))
    if (_FILE_FUNCTION_RE.search(masked) or re.search(r'\bto\s*\(', masked, re.I)
            or strays(sql)):
        _refuse("what this statement reads can't be told")
    return frozenset()


@functools.lru_cache(maxsize=1)
def _require_readable(parse):
    """Refuse every statement where the paths in known ones aren't found: a DuckDB whose parser answers in a shape that
    _path_parameters() doesn't know would otherwise pass them all."""
    for sql in _KNOWN_REROUTES:
        try:
            _path_parameters(parse(sql))
        except ApiError:
            continue
        _refuse("this version of DuckDB describes a statement in a way that isn't known")
    if _path_parameters(parse("SELECT * FROM read_text('s3://b/' || ?)")) != {'1'}:
        _refuse("this version of DuckDB describes a statement in a way that isn't known")


def refuse_rerouted(session, sql, args):
    """Refuse a statement that would have DuckDB ask another server than the connection's for an object - see above.
    ``sql`` and ``args`` are as DuckDB is given them. Asked of a connection that has an object storage prefix only: a
    whole object's URL in allowed_paths is matched as written, `?` and all."""
    conn = session.conn
    reads = session.state.get('reads_object_storage')
    if reads is None:
        prefixes = conn.execute("SELECT current_setting('allowed_directories')").fetchone()[0] or []
        reads = session.state['reads_object_storage'] = any(
            _OBJECT_STORE_RE.search(str(prefix)) for prefix in prefixes)
    if not reads:
        return

    def parse(text):
        answer = json.loads(conn.execute('SELECT json_serialize_sql(?::VARCHAR, skip_null := true)',
                                         [text]).fetchone()[0])
        return None if answer.get('error') else answer['statements']
    _require_readable(_Parser(parse))
    used = _checked(sql, _Parser(parse))
    for number in used:
        value = args[int(number) - 1] if number.isdigit() and args and int(number) <= len(args) else '?'
        if isinstance(value, str) and _strays(value):
            _refuse('a parameter in one here has')


class _Parser:
    """A parse function that the cache above takes for any other: what a statement parses to doesn't depend on which
    connection is asked."""

    def __init__(self, parse):
        self._parse = parse

    def __call__(self, text):
        return self._parse(text)

    def __eq__(self, other):
        return isinstance(other, _Parser)

    def __hash__(self):
        return 0


# ---- automatic views (auto_views: true) ----

# What a file's extension says about how to read it - and the reader for a folder of them.
_READERS = {'parquet': "read_parquet({}, hive_partitioning = true, union_by_name = true)",
            'csv': "read_csv({}, union_by_name = true)", 'tsv': "read_csv({}, delim = '\t', union_by_name = true)",
            'json': "read_json({}, union_by_name = true)", 'ndjson': "read_json({}, union_by_name = true)",
            'jsonl': "read_json({}, union_by_name = true)"}
AUTO_VIEW_LIMIT = 10_000  # files listed per folder - enough for any sensible layout, and a bound on a huge bucket


def _view_name(stem, taken):
    name = re.sub(r'[^a-z0-9_]', '_', stem.lower()).strip('_') or 'files'
    if name[0].isdigit():
        name = 'v_' + name
    name = name[:60]
    candidate, n = name, 2
    while candidate in taken:
        candidate, n = f'{name}_{n}', n + 1
    return candidate


def _extension(path):
    name = path.rsplit('/', 1)[-1].lower()
    for suffix in ('.gz', '.zst'):  # read_csv/read_json decompress these by themselves
        if name.endswith(suffix):
            name = name[:-len(suffix)]
    return name.rsplit('.', 1)[-1] if '.' in name else ''


def auto_views(conn, details):
    """A view per file and per subfolder under each allowed folder or prefix, and per allowed file: {name: SQL}.

    - `orders.parquet` directly inside -> `orders`, reading that file;
    - a subfolder `events/` -> `events`, reading every file of its kind beneath it (`events/**/*.parquet`, with
      hive-style `key=value/` folders as columns); a subfolder holding two kinds gets one view per kind
      (`events_csv`, `events_parquet`);
    - an allowed file (a web address, say) -> a view named after it.

    Listing goes through DuckDB's own glob(), after the connection is locked - so it sees exactly what the connection
    may read. A file of a kind it doesn't know is left out; one that can't be read is skipped when its view is
    created."""
    found = {}
    for entry in details.get('allowed_paths') or []:
        if not entry.endswith('/'):
            kind = _extension(entry)
            if kind in _READERS:
                found[_view_name(entry.rsplit('/', 1)[-1].split('.')[0], found)] = _READERS[kind].format(_quote(entry))
            continue
        base = _resolve_local(entry) if not entry.startswith(REMOTE_SCHEMES) else entry
        base = base if base.endswith('/') else base + '/'
        try:
            files = [row[0] for row in conn.execute(
                f'SELECT file FROM glob({_quote(base + "**")}) LIMIT {AUTO_VIEW_LIMIT}').fetchall()]
        except Exception as error:  # an unreachable bucket: no views from it, and the log says why
            logging.getLogger('queryapigate').warning('auto_views: could not list %s: %s', entry,
                                                      str(error).splitlines()[0])
            continue
        folders = {}
        for path in sorted(files):
            relative = path[len(base):] if path.startswith(base) else path.rsplit('/', 1)[-1]
            kind = _extension(path)
            if kind not in _READERS:
                continue
            if '/' not in relative:
                found[_view_name(relative.split('.')[0], found)] = _READERS[kind].format(_quote(path))
            else:
                folders.setdefault(relative.split('/', 1)[0], set()).add(kind)
        for folder, kinds in sorted(folders.items()):
            for kind in sorted(kinds):
                stem = folder if len(kinds) == 1 else f'{folder}_{kind}'
                pattern = f'{base}{folder}/**/*.{kind}'
                found[_view_name(stem, found)] = _READERS[kind].format(_quote(pattern))
    return {name: f'SELECT * FROM {reader}' for name, reader in found.items()}
