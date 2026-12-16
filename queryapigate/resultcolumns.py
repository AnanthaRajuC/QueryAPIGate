"""Typed result columns (ADR 0034): a saved query's columns and their types, known before it runs.

A column's type is a **wire kind** - the shape its value takes in the response, decided by what the driver hands Python
(formats.py writes it), never by the database's name for it alone - plus the database's own name (`db_type`). MySQL's
BOOLEAN is a TINYINT, so it's an `integer`; its JSON is text, so a `string`; H2's DECIMAL comes back a float.

A version is **described** when it's saved: its statement runs for no rows (runners.describing(): LIMIT 0 where the
window is the statement's own), and the driver's column description is mapped to kinds. Only a statement that reads is
described, with parameters bound to their default, else their example, else NULL. SQLite reports no types, so its
statement becomes a temporary view in a separate in-memory database that attaches the file read-only, and the view's
declared column types are read. A describe never fails a save: what went wrong is kept with the version, and the first
run, a refresh (POST .../describe) or `queryapigate describe` fills the types in later. MongoDB has none but what a
definition declares (`column_types`, which may only fill what a describe couldn't type).

A steps version (ADR 0040) answers with its result step's rows, so that step is what is described: as it is when it
reads, and as `SELECT <what it gives back> FROM <the table written>` when it writes with RETURNING (or OUTPUT
INSERTED, or from a FINAL TABLE) - never by running the write. Its dotted values are bound to NULL.

The types are kept per version in `query_result_columns`, outside the definition: they're derived, and change on a
refresh while the version doesn't. Served per caller - the caller's masking applied - in /openapi.json, MCP's output
schemas and /catalog.
"""
import json
import logging
import re
import threading

from . import config, db, scope, sqltools, store
from . import params as param_rules
from .errors import ApiError

log = logging.getLogger('queryapigate')

KINDS = ('integer', 'decimal', 'float', 'boolean', 'string', 'uuid', 'date', 'timestamp', 'timestamptz', 'time',
         'interval', 'binary', 'json', 'array', 'unknown')
DESCRIBE_TIMEOUT = 10.0  # seconds a describe may run, at most - the run timeout when that is lower

_TIMESTAMP = r'^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,9})?$'
_TIME = r'^\d{2}:\d{2}:\d{2}(\.\d{1,9})?([+-]\d{2}:\d{2}(:\d{2})?|Z)?$'
_SCHEMAS = {
    'integer': {'type': 'integer', 'format': 'int64'},
    'decimal': {'type': 'number'},
    'float': {'type': 'number', 'format': 'double'},
    'boolean': {'type': 'boolean'},
    'string': {'type': 'string'},
    'uuid': {'type': 'string', 'format': 'uuid'},
    'date': {'type': 'string', 'format': 'date'},
    # without a zone: a space and no offset, so not RFC 3339's date-time (formats.timestamp_text())
    'timestamp': {'type': 'string', 'pattern': _TIMESTAMP},
    'timestamptz': {'type': 'string', 'format': 'date-time'},
    'time': {'type': 'string', 'pattern': _TIME},
    'interval': {'type': 'string'},
    'binary': {'type': 'string', 'format': 'byte'},
    'json': {},
    'unknown': {},
}


# ---- Kinds, engine by engine: what the driver hands Python for a type ----

_PG_KINDS = {
    'int2': 'integer', 'int4': 'integer', 'int8': 'integer', 'oid': 'integer',
    'numeric': 'decimal', 'float4': 'float', 'float8': 'float', 'bool': 'boolean',
    'text': 'string', 'varchar': 'string', 'bpchar': 'string', 'name': 'string', 'char': 'string',
    'citext': 'string', 'inet': 'string', 'cidr': 'string', 'macaddr': 'string', 'money': 'string', 'xml': 'string',
    'uuid': 'uuid', 'date': 'date', 'timestamp': 'timestamp', 'timestamptz': 'timestamptz', 'time': 'time',
    'timetz': 'time', 'interval': 'interval', 'bytea': 'binary', 'json': 'json', 'jsonb': 'json',
}


def _mysql_kind(type_code, charset):
    from mysql.connector import FieldType
    name = FieldType.get_info(type_code) or ''
    if name in ('TINY', 'SHORT', 'INT24', 'LONG', 'LONGLONG', 'YEAR'):
        return 'integer', name  # BOOLEAN is TINYINT(1): 0 or 1
    if name in ('DECIMAL', 'NEWDECIMAL'):
        return 'decimal', name
    if name in ('FLOAT', 'DOUBLE'):
        return 'float', name
    if name == 'JSON':
        return 'string', name  # the connector hands JSON over as its text
    if name in ('VAR_STRING', 'STRING', 'VARCHAR', 'BLOB', 'TINY_BLOB', 'MEDIUM_BLOB', 'LONG_BLOB', 'ENUM', 'SET'):
        return ('binary' if charset == 63 else 'string'), name  # charset 63 is `binary`: BLOB, VARBINARY
    if name == 'DATE':
        return 'date', name
    if name in ('DATETIME', 'TIMESTAMP'):
        return 'timestamp', name
    if name == 'TIME':
        return 'interval', name  # a duration that may pass 24 hours: the connector gives a timedelta
    return 'unknown', name


def _unwrap(type_name, *wrappers):
    """'Nullable(LowCardinality(String))' -> ('String', True): the type inside, and whether Nullable was one."""
    nullable = False
    changed = True
    while changed:
        changed = False
        for wrapper in wrappers:
            if type_name.startswith(wrapper + '(') and type_name.endswith(')'):
                nullable = nullable or wrapper == 'Nullable'
                type_name, changed = type_name[len(wrapper) + 1:-1], True
    return type_name, nullable


def _clickhouse_kind(type_name):
    base, _ = _unwrap(type_name, 'Nullable', 'LowCardinality')
    if base.startswith('Array('):
        return 'array', _clickhouse_kind(base[6:-1])
    head = base.split('(', 1)[0]
    if re.fullmatch(r'U?Int\d+', head):
        return 'integer'
    if head.startswith('Decimal'):
        return 'decimal'
    if head.startswith('Float'):
        return 'float'
    if head == 'Bool':
        return 'boolean'
    if head in ('String', 'FixedString', 'Enum8', 'Enum16', 'IPv4', 'IPv6'):
        return 'string'
    if head == 'UUID':
        return 'uuid'
    if head in ('Date', 'Date32'):
        return 'date'
    if head in ('DateTime', 'DateTime64'):
        # a zone of its own makes the driver hand over an aware datetime; otherwise a naive one
        return 'timestamptz' if "'" in base else 'timestamp'
    if head in ('Map', 'Tuple', 'JSON', 'Object'):
        return 'json'
    return 'unknown'


def _duckdb_kind(type_name):
    name = type_name.upper()
    if name.endswith('[]'):
        return 'array', _duckdb_kind(name[:-2])
    head = name.split('(', 1)[0]
    if head in ('TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'HUGEINT', 'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT',
                'UHUGEINT'):
        return 'integer'
    if head == 'DECIMAL':
        return 'decimal'
    if head in ('DOUBLE', 'FLOAT', 'REAL'):
        return 'float'
    if head == 'BOOLEAN':
        return 'boolean'
    if head in ('VARCHAR', 'JSON'):
        return 'string'
    if head == 'UUID':
        return 'uuid'
    if head == 'DATE':
        return 'date'
    if name == 'TIMESTAMP WITH TIME ZONE':
        return 'timestamptz'
    if head in ('TIMESTAMP', 'TIMESTAMP_S', 'TIMESTAMP_MS', 'TIMESTAMP_NS'):
        return 'timestamp'
    if head == 'TIME':
        return 'time'
    if head == 'INTERVAL':
        return 'interval'
    if head == 'BLOB':
        return 'binary'
    if head in ('STRUCT', 'MAP'):
        return 'json'
    return 'unknown'


def _trino_kind(type_name):
    name = type_name.lower()
    if name.startswith('array(') and name.endswith(')'):
        return 'array', _trino_kind(name[6:-1])
    head = name.split('(', 1)[0]
    if head in ('tinyint', 'smallint', 'integer', 'bigint'):
        return 'integer'
    if head == 'decimal':
        return 'decimal'
    if head in ('double', 'real'):
        return 'float'
    if head == 'boolean':
        return 'boolean'
    if head in ('varchar', 'char', 'json', 'ipaddress'):
        return 'string'
    if head == 'uuid':
        return 'uuid'
    if head == 'date':
        return 'date'
    if head == 'timestamp':
        return 'timestamptz' if 'with time zone' in name else 'timestamp'
    if head == 'time' and 'with time zone' not in name:
        return 'time'
    if head == 'varbinary':
        return 'binary'
    if head in ('map', 'row'):
        return 'json'
    return 'unknown'


def _jdbc_kind(type_name):
    """H2's and a JDBC driver's type names, as JayDeBeApi converts their values: DECIMAL comes back a float, BOOLEAN as
    1 or 0, dates and times as ISO text; a zoned timestamp or binary arrives as a Java object, so it stays unknown."""
    name = type_name.upper()
    if name in ('INTEGER', 'INT', 'BIGINT', 'SMALLINT', 'TINYINT'):
        return 'integer'
    if name in ('DECIMAL', 'NUMERIC', 'DOUBLE PRECISION', 'DOUBLE', 'REAL', 'FLOAT', 'DECFLOAT'):
        return 'float'
    if name == 'BOOLEAN':
        return 'integer'  # a java.lang.Boolean reaches the JSON as 1 or 0
    if name in ('CHARACTER VARYING', 'VARCHAR', 'CHARACTER', 'CHAR', 'CLOB', 'CHARACTER LARGE OBJECT',
                'VARCHAR_IGNORECASE', 'ENUM'):
        return 'string'
    if name == 'UUID':
        return 'uuid'
    if name == 'DATE':
        return 'date'
    if name == 'TIMESTAMP':
        return 'timestamp'
    if name == 'TIME':
        return 'time'
    return 'unknown'


def _sqlite_kind(declared):
    """SQLite's declared type, by its affinity rules (https://sqlite.org/datatype3.html#affinity_name_examples). SQLite
    doesn't enforce it - unless the table is STRICT - so these are what the table says, not a promise."""
    name = (declared or '').upper()
    if not name:
        return 'unknown'  # an expression: no declared type
    if 'INT' in name:
        return 'integer'
    if any(word in name for word in ('CHAR', 'CLOB', 'TEXT')):
        return 'string'
    if 'BLOB' in name:
        return 'binary'
    if any(word in name for word in ('REAL', 'FLOA', 'DOUB')):
        return 'float'
    if any(word in name for word in ('DATE', 'TIME')):
        return 'string'  # NUMERIC affinity keeps an ISO date as the text it is
    if 'BOOL' in name:
        return 'integer'
    if any(word in name for word in ('DECIMAL', 'NUMERIC')):
        return 'decimal'
    return 'unknown'


def _column(name, kind, db_type, nullable=True, items=None):
    out = {'name': name, 'kind': kind, 'db_type': db_type, 'nullable': nullable}
    if kind == 'array':
        out['items'] = items or 'unknown'
    return out


def _split(kind):
    """('array', 'integer') -> ('array', 'integer'); 'integer' -> ('integer', None)."""
    if isinstance(kind, tuple):
        inner = kind[1]
        return 'array', inner[0] if isinstance(inner, tuple) else inner  # an array of arrays: of its own kind
    return kind, None


def _from_description(dialect, found, names, connection_name):
    """The columns of a statement just described (runners.describing()), as kinds."""
    from .formats import _unique
    names = _unique(names)
    if dialect == 'clickhouse' and found.get('clickhouse') is not None:
        out = []
        for name, (_, type_name) in zip(names, found['clickhouse'], strict=False):
            kind, items = _split(_clickhouse_kind(type_name))
            out.append(_column(name, kind, type_name, nullable=_unwrap(type_name, 'Nullable', 'LowCardinality')[1],
                               items=items))
        return out
    if dialect == 'duckdb' and found.get('duckdb') is not None:
        out = []
        for name, (_, type_name, null, *_) in zip(names, found['duckdb'], strict=False):
            kind, items = _split(_duckdb_kind(str(type_name)))
            out.append(_column(name, kind, str(type_name), nullable=null != 'NO', items=items))
        return out
    if dialect in ('h2', 'jdbc') and found.get('jdbc'):
        return [_column(name, _jdbc_kind(type_name), type_name, nullable)
                for name, (type_name, nullable) in zip(names, found['jdbc'], strict=False)]
    description = found.get('description') or []
    if dialect == 'postgres':
        return _postgres_columns(names, description, connection_name)
    out = []
    for name, entry in zip(names, description, strict=False):
        type_code = entry[1]
        nullable = entry[6] is not False if len(entry) > 6 else True
        if dialect == 'mysql':
            charset = entry[8] if len(entry) > 8 else None
            kind, db_type = _mysql_kind(type_code, charset)
            out.append(_column(name, kind, db_type, nullable))
        elif dialect == 'duckdb':
            kind, items = _split(_duckdb_kind(str(type_code)))
            out.append(_column(name, kind, str(type_code), True, items))
        elif dialect == 'trino':
            kind, items = _split(_trino_kind(str(type_code)))
            out.append(_column(name, kind, str(type_code), True, items))
        else:
            out.append(_column(name, 'unknown', str(type_code) if type_code is not None else None))
    return out


def _postgres_columns(names, description, connection_name):
    """PostgreSQL's description gives type OIDs: named through pg_type, arrays by their element's type."""
    from . import engine
    oids = sorted({int(entry[1]) for entry in description if entry[1] is not None})
    known = {}
    if oids:
        listed = ', '.join(str(oid) for oid in oids)
        result = engine.execute_sql(
            'SELECT t.oid::int8 AS oid, t.typname AS name, e.typname AS element FROM pg_type t '
            f"LEFT JOIN pg_type e ON e.oid = t.typelem AND t.typcategory = 'A' WHERE t.oid IN ({listed})",
            connection_name, 1000, 0, timeout=DESCRIBE_TIMEOUT, allow_writes=False)
        known = {int(row[0]): (row[1], row[2]) for row in result.rows}
    out = []
    for name, entry in zip(names, description, strict=False):
        type_name, element = known.get(int(entry[1]), (None, None)) if entry[1] is not None else (None, None)
        precision, scale = (entry[4], entry[5]) if len(entry) > 5 else (None, None)
        shown = f'{type_name}({precision},{scale})' if type_name == 'numeric' and precision else type_name
        if element:
            out.append(_column(name, 'array', f'{element}[]', items=_PG_KINDS.get(element, 'unknown')))
        else:
            out.append(_column(name, _PG_KINDS.get(type_name, 'unknown'), shown))
    return out


def _describe_sqlite(details, sql):
    """SQLite: the statement as a temporary view - a read-only connection refuses even one, so it's made in a separate
    in-memory database that attaches the connection's file read-only - and the view's declared column types read. The
    file is the one the connection's own checks resolve (runners._resolve_db_file())."""
    import sqlite3
    from pathlib import Path

    from . import runners
    path = runners._resolve_db_file(details, 'SQLite')
    # URI filenames on, for ATTACH's `file:...?mode=ro`: off by default in some SQLite builds (RHEL's), which would read
    # it as a plain file name - and make a new, empty database by it
    conn = sqlite3.connect('file::memory:', uri=True, timeout=config.CONNECT_TIMEOUT)
    try:
        conn.execute('ATTACH DATABASE ? AS source', (f'{Path(path).as_uri()}?mode=ro',))
        conn.execute(f'CREATE TEMP VIEW qag_describe AS {sql}')
        columns = conn.execute('PRAGMA temp.table_info(qag_describe)').fetchall()
    finally:
        conn.close()
    from .formats import _unique
    names = _unique([c[1] for c in columns])
    return [_column(name, _sqlite_kind(c[2]), c[2] or None, nullable=not c[3]) for name, c in zip(names, columns,
                                                                                                    strict=False)]


# ---- The describe ----

def _bound_values(data, sql):
    """What each parameter is bound to for a describe: its default, else its example, else NULL - and a steps
    version's dotted values (:person.id) NULL. A `{name}` text placeholder becomes part of the SQL text, so one with
    neither can't be described."""
    values = {}
    for name, spec in param_rules.read_definitions(data.get('query_parameters')).items():
        values[name] = spec['default'] if spec['has_default'] else spec['example'] if spec['has_example'] else None
    for name in sqltools.placeholder_names(sql):
        values.setdefault(name, None)
    for name in set(re.findall(r'\{(\w+)\}', sql)):
        if values.get(name) is None:
            raise ApiError(f'{{{name}}} is a text placeholder with neither a default nor an example to describe it '
                           'with', code='not_described')
    return values


def describe(data):
    """Describe a version's definition ``data`` (its stored fields): its columns, with kinds. Raises ApiError
    `not_described` when it can't be - a write, a Mongo query, a placeholder with nothing to bind - or the database's
    own error when the statement fails."""
    if data.get('query_type') == 'mongo':
        raise ApiError('A MongoDB query has no column types of its own - declare them in column_types',
                       code='not_described')
    connection_name = data.get('connection_name')
    if not connection_name:
        raise ApiError('The query names no connection', code='not_described')
    details = store.get_connection(connection_name)
    dialect = details['db']
    if data.get('steps'):  # ADR 0040: the result step's rows - a write's RETURNING read as the SELECT it equals
        from . import steps
        statement = steps.result_as_select(data, dialect)
    else:
        statement = data['sql_query']
        if not sqltools.is_read_only(statement, **sqltools.read_as(details)):
            raise ApiError('Only a statement that reads is described - this one writes', code='not_described')
    values = _bound_values(data, statement)
    sql = sqltools.fill_placeholders(statement, values, definitions=data.get('query_parameters'),
                                     **sqltools.read_as(details))
    if dialect == 'sqlite':
        # a view holds no parameters: each :name becomes NULL - types don't depend on values - found as a run finds
        # them, never inside a string or a comment
        literal = sqltools._param_re(dialect).sub(lambda m: 'NULL' if m.group('name') else m.group(0), sql)
        return _describe_sqlite(details, literal)
    from . import engine, runners
    timeout = min(config.query_timeout() or DESCRIBE_TIMEOUT, DESCRIBE_TIMEOUT)
    with runners.describing() as described:
        result = engine.execute_sql(sql, connection_name, 1, 0, values, timeout=timeout, allow_writes=False,
                                    key_name='-')
    found = described.found or {}
    return _from_description(dialect, found, list(result.columns), connection_name)


def apply_declared(columns, declared):
    """Fill what a describe couldn't type with the definition's `column_types` - and refuse one that contradicts what
    the database said: a contract the server can't keep is worse than none. A declared name the result doesn't have is
    refused too."""
    declared = declared or {}
    names = {c['name'] for c in columns}
    missing = sorted(set(declared) - names) if columns else []
    if missing:
        raise ApiError(f"column_types names {', '.join(missing)}, which the result doesn't have", code='invalid_body')
    out = []
    for column in columns:
        kind = declared.get(column['name'])
        if kind is None:
            out.append(column)
        elif column['kind'] in ('unknown', kind):
            out.append({**column, 'kind': kind, 'declared': True})
        else:
            raise ApiError(f"column_types says {column['name']} is {kind}, but the database says {column['kind']} "
                           f"({column['db_type']})", code='invalid_body')
    if not columns:  # nothing described - a Mongo query: what's declared is all there is
        out = [{**_column(name, kind, None), 'declared': True} for name, kind in declared.items()]
    return out


def validate_declared(value):
    """`column_types` as a definition carries it: {column: kind}."""
    if value is None:
        return {}
    if not isinstance(value, dict) or len(value) > 500:
        raise ApiError('column_types maps result columns to kinds - at most 500', code='invalid_body')
    allowed = [k for k in KINDS if k != 'unknown']
    for column, kind in value.items():
        if not isinstance(column, str) or not column or len(column) > 128 or kind not in allowed:
            raise ApiError(f"column_types maps each result column to one of: {', '.join(allowed)}", code='invalid_body')
    return dict(value)


def record_for(data):
    """A version's record - {'columns', 'source', 'described_at', 'error'} - described now, never raising for the
    database: what went wrong is the record's `error`. A declared type that contradicts the database does raise."""
    try:
        columns = describe(data)
        error = None
    except ApiError as failure:
        if failure.code == 'invalid_body':
            raise
        columns, error = [], failure.message
    except Exception as failure:  # noqa: BLE001 - a database's own error: kept with the version, never a failed save
        columns, error = [], str(failure).splitlines()[0][:500] if str(failure) else type(failure).__name__
    columns = apply_declared(columns, data.get('column_types'))
    return {'columns': columns, 'source': 'describe', 'described_at': store.now(), 'error': error}


# ---- Kept per version ----

def save(name, version, record):
    ws = scope.current()
    with db.transaction() as conn:
        conn.execute('DELETE FROM query_result_columns WHERE workspace = ? AND query_name = ? AND version = ?',
                     (ws, name, version))
        conn.execute('INSERT INTO query_result_columns (workspace, query_name, version, columns_json, source, '
                     'described_at, error) VALUES (?, ?, ?, ?, ?, ?, ?)',
                     (ws, name, version, json.dumps(record['columns']), record['source'], record['described_at'],
                      record['error']))


def _row(row):
    return {'columns': json.loads(row['columns_json'] or '[]'), 'source': row['source'],
            'described_at': row['described_at'], 'error': row['error']}


def load(name, version):
    row = db.connection().execute(
        'SELECT columns_json, source, described_at, error FROM query_result_columns WHERE workspace = ? AND '
        'query_name = ? AND version = ?', (scope.current(), name, version)).fetchone()
    return _row(row) if row is not None else None


def load_all():
    """{(query name, version): record} for this workspace - one read, for a listing."""
    rows = db.connection().execute(
        'SELECT query_name, version, columns_json, source, described_at, error FROM query_result_columns '
        'WHERE workspace = ?', (scope.current(),)).fetchall()
    return {(row['query_name'], row['version']): _row(row) for row in rows}


def describe_version(name, version, data, source='describe'):
    """Describe a stored version and keep what was found; returns the record."""
    record = record_for(data)
    record['source'] = source
    save(name, version, record)
    return record


# A run of a version with no record describes it once, in this process: then it's known, and a run costs one lookup.
_known: set = set()
_tried: set = set()
_known_lock = threading.Lock()


def ensure(name, version, data):
    """After a successful run (app.run_saved()): describe the version if nothing has, once per process. Never
    raises - a failure is the record's error, or, if even that can't be stored, only logged. A version is known by its
    uuid too: one deleted and saved again under the same number is another version."""
    key = (scope.current(), name, version, data.get('uuid'))
    with _known_lock:
        if key in _known or key in _tried:
            return
        _tried.add(key)
    try:
        if load(name, version) is None:
            describe_version(name, version, data, source='run')
        with _known_lock:
            _known.add(key)
    except Exception:  # noqa: BLE001 - the run itself succeeded; its types wait for a refresh
        log.warning('Could not describe %s v%s after its first run', name, version, exc_info=True)


# ---- The schema a caller is given ----

def _property(column, description=None, action=None, flavor='openapi'):
    """One column's schema: its kind's, nullable, with its description - or what the caller's masking makes it."""
    if action in ('null',):
        schema = {'description': 'Always null for this caller: masked.'}
        return schema if flavor != 'openapi' else {**schema, 'nullable': True}
    if action == 'hash':
        base = {'type': 'string', 'pattern': '^[0-9a-f]{16}$'}
        kind = 'string'
    elif action == 'mask':
        if column['kind'] != 'string':
            schema = {'description': 'Always null for this caller: masked.'}
            return schema if flavor != 'openapi' else {**schema, 'nullable': True}
        base, kind = dict(_SCHEMAS['string']), 'string'
    elif column['kind'] == 'array':
        # a result's array is written as its JSON text (formats._cell(), and the data plane alike): a string
        items = column.get('items') or 'unknown'
        base = {'type': 'string', 'description': f'A JSON array of {items} values, as its text.'}
        kind = 'array'
    else:
        base, kind = dict(_SCHEMAS.get(column['kind'], {})), column['kind']
    if description:
        base['description'] = description + (f" {base['description']}" if 'description' in base else '')
    if 'type' in base and column.get('nullable', True):
        if flavor == 'openapi':
            base['nullable'] = True
        else:
            base['type'] = [base['type'], 'null']
    if flavor == 'openapi':
        base['x-queryapigate-kind'] = kind
        if column.get('db_type'):
            base['x-queryapigate-db-type'] = column['db_type']
    return base


def row_schema(record, descriptions=None, masked=None, flavor='openapi'):
    """A row's JSON Schema from a version's record: every column a property, all required - a row has them all, null
    or not - and the row left open (no additionalProperties: false), so a result that drifted is never rejected
    outright. ``masked`` is {column: action} for this caller (masking.describe()); a dropped column is left out.
    `flavor` 'openapi' writes nullable and x- extensions (OpenAPI 3.0.3); 'json' writes type arrays (MCP)."""
    if not record or not record.get('columns'):
        return None
    masked = masked or {}
    descriptions = descriptions or {}
    properties = {}
    for column in record['columns']:
        action = masked.get(column['name'])
        if action == 'drop':
            continue
        properties[column['name']] = _property(column, descriptions.get(column['name']), action, flavor)
    schema = {'type': 'object', 'properties': properties}
    if properties:
        schema['required'] = list(properties)
    return schema


def masked_actions(permission, data, connection_name):
    """{result column: action} the caller gets, from the query's own rules and theirs - {} for none, None when their
    masking can't follow the query (it's refused for them)."""
    from . import masking
    rules = (data.get('mask') or []) + (getattr(permission, 'mask', None) or [])
    if not rules or data.get('query_type') == 'mongo':
        return {}
    try:
        dialect = store.get_connection(connection_name)['db']
        if data.get('steps'):  # ADR 0040: the result step's rows, masked as a call masks them (engine.check_steps())
            from . import steps
            sql = steps.result_sql(data, dialect)
        else:
            sql = data.get('sql_query') or ''
        described = masking.describe(rules, sql, connection_name, dialect)
    except ApiError:
        return None
    if described.get('refused'):
        return None
    return {entry['column']: entry['action'] for entry in described.get('masked') or []}


# ---- What a new version changes for callers ----

def compare(before, after):
    """What ``after``'s columns change against ``before``'s (records, or None): a list of
    {'column', 'change': removed|kind|nullable|added|order, 'from', 'to', 'breaking'}. Nothing to compare - no record
    on either side - is no change."""
    if not before or not after or not before.get('columns') or not after.get('columns'):
        return []
    old = {c['name']: c for c in before['columns']}
    new = {c['name']: c for c in after['columns']}
    changes = []
    for name, column in old.items():
        if name not in new:
            changes.append({'column': name, 'change': 'removed', 'from': column['kind'], 'to': None,
                            'breaking': True})
            continue
        now = new[name]
        if now['kind'] != column['kind'] and 'unknown' not in (now['kind'], column['kind']):
            changes.append({'column': name, 'change': 'kind', 'from': column['kind'], 'to': now['kind'],
                            'breaking': True})
        elif now.get('nullable', True) != column.get('nullable', True):
            changes.append({'column': name, 'change': 'nullable', 'from': column.get('nullable', True),
                            'to': now.get('nullable', True), 'breaking': True})
    for name, column in new.items():
        if name not in old:
            changes.append({'column': name, 'change': 'added', 'from': None, 'to': column['kind'],
                            'breaking': False})
    kept_old = [n for n in old if n in new]
    kept_new = [n for n in new if n in old]
    if kept_old != kept_new:
        changes.append({'column': None, 'change': 'order', 'from': kept_old, 'to': kept_new, 'breaking': False})
    return changes


def recent_callers(name, days=7):
    """The callers that ran a query in the last ``days`` days - who a breaking change would reach. From run history,
    newest first; at most a thousand runs read."""
    from datetime import datetime, timedelta

    from . import history
    since = (datetime.now() - timedelta(days=days)).strftime('%Y-%m-%d %H:%M:%S')
    entries, _ = history.search(query=name, since=since, limit=1000)
    return sorted({entry.get('key_name') for entry in entries if entry.get('key_name') not in (None, '', '-')})


def change_report(name, record):
    """What saving a version with ``record`` changes against the query's published version - and, when that breaks
    something, who ran it lately. None when there's nothing to compare."""
    try:
        content = store.load_versions(store.resolve_saved_file(name, check_exists=False), with_history=False)
    except ApiError:
        return None
    published = store.read_published(content)
    if published is None:
        return None
    changes = compare(load(name, published), record)
    breaking = [c for c in changes if c['breaking']]
    return {'against': published, 'changes': changes,
            'callers': recent_callers(name) if breaking else []}


def describe_published(names=None, everything=False):
    """Describe published versions in this workspace - `queryapigate describe`, and the examples as they load. With
    ``names``, those queries'; else every one with no record yet, or every one with ``everything``. Returns
    [(name, version, record)]; a query named that has no published version is skipped."""
    records = load_all()
    done = []
    for name, number, data, _collection in store.live_versions():
        if names is not None and name not in names:
            continue
        if names is None and not everything and (name, number) in records:
            continue
        done.append((name, number, describe_version(name, number, data)))
    return done


# ---- Exports keep their schema ----

_UNSIGNED_64 = re.compile(r'^(UInt64|UInt128|UInt256|Int128|Int256|UBIGINT|HUGEINT|UHUGEINT)$', re.I)
_SCALE = re.compile(r'\(\s*\d+\s*,\s*(\d+)\s*\)')
_PARQUET = {'float': 'DOUBLE', 'boolean': 'BOOLEAN', 'string': 'VARCHAR', 'uuid': 'VARCHAR', 'date': 'DATE',
            'timestamp': 'TIMESTAMP', 'timestamptz': 'TIMESTAMPTZ'}


def parquet_types(record, dialect):
    """{column: DuckDB type} for an export's Parquet file from a version's record - only for an engine that enforces
    its types: SQLite doesn't, MongoDB has none, and a type people declared is a promise the server never checks. A
    kind with no fixed Parquet type (an interval, JSON, an array, binary) is left to the values, as before."""
    if not record or not record.get('columns') or dialect in ('sqlite', 'mongo'):
        return None
    out = {}
    for column in record['columns']:
        if column.get('declared'):
            continue
        kind, db_type = column['kind'], (column.get('db_type') or '').strip()
        if kind == 'integer':
            inner = _unwrap(db_type, 'Nullable', 'LowCardinality')[0]
            out[column['name']] = 'DECIMAL(38,0)' if _UNSIGNED_64.match(inner) else 'BIGINT'
        elif kind == 'decimal':
            scale = _SCALE.search(db_type)
            if scale:  # without its scale, the values say it, as before
                out[column['name']] = f'DECIMAL(38,{min(int(scale.group(1)), 18)})'
        elif kind == 'time':
            if db_type.lower() != 'timetz':  # a time with its zone is left to the values
                out[column['name']] = 'TIME'
        elif kind in _PARQUET:
            out[column['name']] = _PARQUET[kind]
    return out or None


def parquet_types_for(name, version, data):
    """parquet_types() of a saved query's version, read from the store - None when it isn't described."""
    if data.get('query_type') == 'mongo':
        return None
    try:
        dialect = store.get_connection(data.get('connection_name'))['db']
    except ApiError:
        return None
    return parquet_types(load(name, version), dialect)


def without_masked(types, masked):
    """``types`` (parquet_types()) less the columns masking changed on this run (``masked``, a run's fired rules:
    [{'column', 'action'}]) - a hashed number is text, a nulled one empty: the values say what they've become."""
    if not types or not masked:
        return types
    changed = {entry.get('column') for entry in masked if isinstance(entry, dict)}
    return {name: kind for name, kind in types.items() if name not in changed} or None

