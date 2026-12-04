"""A table's read queries, generated (experimental; production-test gap 8): what moving an application's repository
methods onto saved queries starts from.

In the load test 49 Spring Data JPA methods became SQL by hand: each column listed, every BIT(1) boolean cast, each
lookup's parameters typed. Most of those methods are a table's list and its lookups by a key - `findAll`, `findById`,
`findByOwnerId` - and the table already says what they are: its columns, its primary key and its indexes.

For each table this makes:

- `<table>_list` (after a `prefix`, if given): every column, named (never `*`, so a column added later doesn't
  change the API), paged by a cursor on the primary key (`keyset`) - a deep page costs what the first does.
- `<table>_by_<columns>`: one per index - the primary key, each unique index, then the others - each column of the
  index an equality parameter, typed from the column: an integer, a boolean, text with its length's `max_length`, an
  `enum` of an enum column's values, a `pattern` and an `example` for a decimal, date, timestamp or UUID (a bad value
  is a 400, not a database error; the example is what a plan check binds). Only indexed columns, so every lookup
  reads the index and the plan check (plancheck.py) has nothing to say. A lookup that can return many rows pages by
  the primary key too.

`names="camel"` gives each column its camelCase name as an alias (`created_at AS "createdAt"`), and each parameter
its camelCase name, as the entity's JSON had them. MySQL's BIT(1) and TINYINT(1) booleans are served as 1 and 0 - the
data plane decodes BIT as Python does - and the column says so. Nothing is saved here: the definitions are a
configuration file's `queries`, to read, change and apply (`queryapigate generate-queries`, `config apply`), or to save
as drafts in the Console.

PostgreSQL, MySQL, MariaDB and SQLite.
"""
import re

from . import engine, store
from .errors import ApiError

DIALECTS = ('postgres', 'mysql', 'sqlite')
NAMES = ('column', 'camel')
MAX_TABLES = 100
_ROWS = 5000

_DECIMAL = r'-?[0-9]+(\.[0-9]+)?'
_DATE = r'[0-9]{4}-[0-9]{2}-[0-9]{2}'
_TIMESTAMP = _DATE + r'([ T][0-9]{2}:[0-9]{2}(:[0-9]{2}(\.[0-9]{1,6})?)?)?'
_TIMESTAMPTZ = _TIMESTAMP + r'(Z|[+-][0-9]{2}(:?[0-9]{2})?)?'
_UUID = r'[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}'
_INTEGERS = {'smallint', 'integer', 'int', 'bigint', 'tinyint', 'mediumint', 'int2', 'int4', 'int8', 'serial',
             'bigserial', 'smallserial', 'year'}
_FLOATS = {'real', 'double', 'double precision', 'float', 'float4', 'float8'}
_TEXT = {'character varying', 'varchar', 'character', 'char', 'text', 'tinytext', 'mediumtext', 'longtext',
         'citext', 'name', 'bpchar', 'nvarchar', 'nchar', 'clob'}
_NAME_UNSAFE = re.compile(r'[^\w.\-]+')
_PARAM_UNSAFE = re.compile(r'\W+')


# ---- What the table is ----

_PG_TABLE = ("SELECT n.nspname, c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace "
             "WHERE c.relkind IN ('r', 'p', 'v', 'm', 'f') AND c.oid = to_regclass(CASE WHEN :schema = '' "
             "THEN quote_ident(:table) ELSE quote_ident(:schema) || '.' || quote_ident(:table) END)")
_PG_COLUMNS = """
    SELECT a.attname, format_type(a.atttypid, a.atttypmod), t.typname, NOT a.attnotnull,
           CASE WHEN a.atttypmod > 4 AND t.typname IN ('varchar', 'bpchar') THEN a.atttypmod - 4 END,
           (SELECT string_agg(e.enumlabel, chr(31) ORDER BY e.enumsortorder) FROM pg_enum e
             WHERE e.enumtypid = a.atttypid)
    FROM pg_attribute a JOIN pg_type t ON t.oid = a.atttypid
    WHERE a.attrelid = to_regclass(quote_ident(:schema) || '.' || quote_ident(:table)) AND a.attnum > 0
      AND NOT a.attisdropped
    ORDER BY a.attnum
"""
# A plain index's key columns, in order: not partial (indpred), not on an expression (indexprs)
_PG_INDEXES = """
    SELECT i.relname, x.indisprimary, x.indisunique, k.ord, a.attname
    FROM pg_index x
    JOIN pg_class i ON i.oid = x.indexrelid
    CROSS JOIN LATERAL unnest(x.indkey) WITH ORDINALITY AS k(attnum, ord)
    JOIN pg_attribute a ON a.attrelid = x.indrelid AND a.attnum = k.attnum
    WHERE x.indrelid = to_regclass(quote_ident(:schema) || '.' || quote_ident(:table)) AND x.indpred IS NULL
      AND x.indexprs IS NULL AND k.ord <= x.indnkeyatts AND x.indisvalid
    ORDER BY i.relname, k.ord
"""
_MY_COLUMNS = """
    SELECT column_name, column_type, data_type, is_nullable = 'YES', character_maximum_length, table_schema
    FROM information_schema.columns
    WHERE table_schema = CASE WHEN :schema = '' THEN DATABASE() ELSE :schema END AND table_name = :table
    ORDER BY ordinal_position
"""
# A functional index's part has no column_name (MySQL 8.0.13+)
_MY_INDEXES = """
    SELECT index_name, index_name = 'PRIMARY', non_unique = 0, seq_in_index, column_name
    FROM information_schema.statistics
    WHERE table_schema = CASE WHEN :schema = '' THEN DATABASE() ELSE :schema END AND table_name = :table
    ORDER BY index_name, seq_in_index
"""
_SQLITE_COLUMNS = ('SELECT name, type, type, "notnull" = 0, NULL, pk FROM pragma_table_info(:table) ORDER BY cid')
_SQLITE_INDEXES = ("SELECT il.name, il.origin = 'pk', il.\"unique\", ii.seqno, ii.name FROM pragma_index_list(:table) "
                   'il JOIN pragma_index_info(il.name) ii WHERE il.partial = 0 ORDER BY il.seq, ii.seqno')


def _rows(sql, connection_name, values):
    return engine.execute_sql(sql, connection_name, _ROWS, 0, values, allow_writes=False).rows


def describe_table(connection_name, dialect, table, schema=None):
    """{'schema', 'name', 'columns': [{'name', 'type', 'base', 'nullable', 'length', 'enum'}], 'indexes': [{'name',
    'primary', 'unique', 'columns'}]} - the indexes in the order lookups are made: primary, unique, the rest."""
    values = {'table': table, 'schema': schema or ''}
    if dialect == 'postgres':
        found = _rows(_PG_TABLE, connection_name, values)
        if not found:
            raise ApiError(f'No table {_shown(schema, table)} on this connection', 404, code='table_not_found')
        values = {'schema': found[0][0], 'table': found[0][1]}
        columns = _rows(_PG_COLUMNS, connection_name, values)
        index_rows = _rows(_PG_INDEXES, connection_name, values)
        schema_name = found[0][0]
    elif dialect == 'mysql':
        columns = _rows(_MY_COLUMNS, connection_name, values)
        index_rows = _rows(_MY_INDEXES, connection_name, values)
        schema_name = columns[0][5] if columns and schema else None
    else:
        if schema:
            raise ApiError("An SQLite table has no schema to name", code='invalid_body')
        columns = _rows(_SQLITE_COLUMNS, connection_name, values)
        index_rows = _rows(_SQLITE_INDEXES, connection_name, values)
        schema_name = None
    if not columns:
        raise ApiError(f'No table {_shown(schema, table)} on this connection', 404, code='table_not_found')
    out = {'schema': schema_name, 'name': values['table'], 'columns': [], 'indexes': []}
    for name, full, base, nullable, length, extra in columns:
        column = {'name': name, 'type': str(full or ''), 'base': str(base or '').lower(), 'nullable': bool(nullable),
                  'length': int(length) if length else None, 'enum': None}
        if dialect == 'postgres' and extra:
            column['enum'] = str(extra).split('\x1f')
        elif dialect == 'mysql' and column['base'] in ('enum', 'set'):
            column['enum'] = _mysql_enum(column['type']) if column['base'] == 'enum' else None
        out['columns'].append(column)
    if dialect == 'sqlite':  # its rowid primary key has no index of its own: the table says which columns
        key = sorted((row[5], row[0]) for row in columns if row[5])
        if key:
            out['indexes'].append({'name': 'primary key', 'primary': True, 'unique': True,
                                   'columns': [name for _, name in key]})
    grouped = {}
    for index, primary, unique, _position, column in index_rows:
        entry = grouped.setdefault(index, {'name': index, 'primary': bool(primary), 'unique': bool(unique),
                                           'columns': [], 'expression': False})
        if column is None:
            entry['expression'] = True
        else:
            entry['columns'].append(column)
    indexes = [{k: v for k, v in entry.items() if k != 'expression'} for entry in grouped.values()
               if not entry['expression'] and entry['columns']]
    if any(index['primary'] for index in indexes):
        out['indexes'] = []
    out['indexes'] += indexes
    out['indexes'].sort(key=lambda index: (not index['primary'], not index['unique']))
    for index in out['indexes']:  # never null, though SQLite reports its INTEGER PRIMARY KEY nullable
        if index['primary']:
            for column in out['columns']:
                if column['name'] in index['columns']:
                    column['nullable'] = False
    return out


def _mysql_enum(column_type):
    """enum('a','b''c') -> ['a', "b'c"]."""
    inner = column_type[column_type.find('(') + 1:column_type.rfind(')')]
    return [value.replace("''", "'").replace('\\\\', '\\') for value in re.findall(r"'((?:[^']|'')*)'", inner)]


def _shown(schema, table):
    return f'{schema}.{table}' if schema else table


# ---- What is generated ----

def camel(name):
    """created_at -> createdAt; a name with no underscore is kept."""
    parts = [part for part in name.split('_') if part]
    if '_' not in name or not parts:
        return name
    return parts[0].lower() + ''.join(part[:1].upper() + part[1:].lower() for part in parts[1:])


def _quote(identifier, dialect):
    if dialect == 'mysql':
        return '`' + identifier.replace('`', '``') + '`'
    return '"' + identifier.replace('"', '""') + '"'


def _boolean_bits(column, dialect):
    """MySQL's BIT(1) and TINYINT(1): what JPA and Hibernate map a boolean to, served as 1 and 0."""
    return dialect == 'mysql' and column['type'].lower() in ('bit(1)', 'tinyint(1)')


def parameter_rule(column, dialect):
    """The parameter a lookup by `column` takes, or None for a column not looked up by equality (JSON, binary,
    arrays, geometry, ...)."""
    base, full = column['base'], column['type'].lower()
    if dialect == 'sqlite':  # its declared type, by SQLite's own affinity rules
        if 'int' in full:
            base = 'integer'
        elif any(word in full for word in ('char', 'clob', 'text')) or not full:
            base = 'text'
        elif any(word in full for word in ('real', 'floa', 'doub')):
            base = 'real'
        elif 'bool' in full:
            base = 'boolean'
    rule = None
    if _boolean_bits(column, dialect) or base in ('boolean', 'bool'):
        rule = {'type': 'bool'}
    elif base in _INTEGERS:
        rule = {'type': 'int'}
        if dialect == 'mysql' and 'unsigned' in full:
            rule['min'] = 0
    elif base in _FLOATS:
        rule = {'type': 'float'}
    elif base in ('numeric', 'decimal'):
        rule = {'type': 'str', 'pattern': _DECIMAL, 'example': '0'}
    elif base == 'uuid':
        rule = {'type': 'str', 'pattern': _UUID, 'example': '00000000-0000-0000-0000-000000000000'}
    elif base == 'date':
        rule = {'type': 'str', 'pattern': _DATE, 'example': '2026-01-01'}
    elif base in ('timestamptz',) or 'with time zone' in full:
        rule = {'type': 'str', 'pattern': _TIMESTAMPTZ, 'example': '2026-01-01T00:00:00Z'}
    elif base in ('timestamp', 'datetime'):
        rule = {'type': 'str', 'pattern': _TIMESTAMP, 'example': '2026-01-01 00:00:00'}
    elif column['enum']:
        rule = {'type': 'str', 'enum': column['enum']}
    elif base in _TEXT:
        rule = {'type': 'str'}
        if column['length']:
            rule['max_length'] = column['length']
    return rule


def _query_name(*parts):
    name = _NAME_UNSAFE.sub('_', '_'.join(parts)).strip('._- ')
    return name[:100]


def _param_name(column, names):
    name = _PARAM_UNSAFE.sub('_', camel(column) if names == 'camel' else column).strip('_') or 'value'
    return '_' + name if name[0].isdigit() else name


def queries_for(connection_name, dialect, table, names='column', prefix=''):
    """The query definitions for `table` (describe_table()), and notes on what wasn't made and why."""
    notes = []
    shown = _shown(table['schema'], table['name'])
    source = (_quote(table['schema'], dialect) + '.' if table['schema'] else '') + _quote(table['name'], dialect)
    selected, result_names, columns_doc = [], {}, {}
    for column in table['columns']:
        alias = camel(column['name']) if names == 'camel' else column['name']
        result_names[column['name']] = alias
        quoted = _quote(column['name'], dialect)
        selected.append(quoted if alias == column['name'] else f'{quoted} AS {_quote(alias, dialect)}')
        if _boolean_bits(column, dialect):
            columns_doc[alias] = f"{column['name']} {column['type'].upper()}: a boolean, served as 1 or 0"
    select = 'SELECT ' + ', '.join(selected) + ' FROM ' + source
    by_column = {column['name']: column for column in table['columns']}
    primary = next((index for index in table['indexes'] if index['primary']), None)
    # A cursor needs columns unique together and never null: the primary key, else the first unique index like that
    key = primary or next((index for index in table['indexes'] if index['unique'] and
                           not any(by_column[c]['nullable'] for c in index['columns'] if c in by_column)), None)
    # quoted: a camelCase name unquoted is folded to lower case on PostgreSQL
    keyset = (['"' + result_names[c].replace('"', '""') + '"' for c in key['columns']]
              if key and len(key['columns']) <= 4 and all(c in result_names for c in key['columns']) else None)
    if keyset is None:
        notes.append(f'{shown}: no primary key or unique index without nulls - its list pages by offset, in no '
                     'fixed order')

    def entry(name, description, sql, parameters=None, paged=True):
        query = {'name': name, 'connection_name': connection_name, 'description': description, 'sql': sql}
        if parameters:
            query['parameters'] = parameters
        if paged and keyset:
            query['keyset'] = list(keyset)
        if columns_doc:
            query['columns'] = dict(columns_doc)
        return query

    made = [entry(_query_name(prefix + table['name'], 'list'), f'Every row of {shown}, a page at a time', select)]
    seen = set()
    for index in table['indexes']:
        columns = tuple(index['columns'])
        if columns in seen:
            continue
        seen.add(columns)
        missing = [c for c in columns if c not in by_column]
        rules = {c: parameter_rule(by_column[c], dialect) for c in columns if c in by_column}
        unusable = [c for c, rule in rules.items() if rule is None]
        if missing or unusable:
            notes.append(f"{shown}: no lookup by {', '.join(columns)} (index {index['name']}) - "
                         + (f"{', '.join(unusable)} can't be a parameter "
                            f"({', '.join(by_column[c]['type'] for c in unusable)})" if unusable
                            else 'a column the table listing lacks'))
            continue
        parameters, conditions = {}, []
        for column in columns:
            name = _param_name(column, names)
            while name in parameters:
                name += '_'
            rule = dict(rules[column])
            rule['description'] = f"{shown}.{column} ({by_column[column]['type']})"
            parameters[name] = rule
            conditions.append(f'{_quote(column, dialect)} = :{name}')
        one = index['unique'] and not any(by_column[c]['nullable'] for c in columns)
        what = 'The row' if one else 'The rows'
        which = 'primary key' if index['primary'] else f"index {index['name']}"
        made.append(entry(_query_name(prefix + table['name'], 'by', '_and_'.join(columns)),
                          f"{what} of {shown} by {', '.join(columns)} ({which})",
                          select + ' WHERE ' + ' AND '.join(conditions), parameters, paged=not one))
    return made, notes


def generate(connection_name, tables, names='column', collection=None, schema=None, prefix=''):
    """{'queries': [...], 'notes': [...]} for each of `tables` on the connection - a configuration file's queries.
    Nothing is saved."""
    if names not in NAMES:
        raise ApiError(f"names must be one of: {', '.join(NAMES)}", code='invalid_body')
    if not isinstance(tables, list) or not tables or len(tables) > MAX_TABLES or \
            not all(isinstance(t, str) and t for t in tables):
        raise ApiError(f'tables must be a list of 1 to {MAX_TABLES} table names', code='invalid_body')
    if collection:
        store.validate_collection_name(collection)
    if prefix:
        store.saved_path_for_name(prefix)  # a query name's characters
    details = store.get_connection(connection_name)
    dialect = details['db']
    if dialect not in DIALECTS:
        raise ApiError(f'Queries are generated from PostgreSQL, MySQL, MariaDB and SQLite tables, not {dialect}',
                       code='unsupported_operation')
    queries, notes, names_used = [], [], set()
    for name in dict.fromkeys(tables):
        made, said = queries_for(connection_name, dialect, describe_table(connection_name, dialect, name, schema),
                                 names, prefix or '')
        for query in made:
            if query['name'] in names_used:  # two tables whose names sanitize alike
                notes.append(f"{query['name']}: made twice - the second left out")
                continue
            names_used.add(query['name'])
            if collection:
                query['collection'] = collection
            queries.append(query)
        notes += said
    return {'queries': queries, 'notes': notes}
