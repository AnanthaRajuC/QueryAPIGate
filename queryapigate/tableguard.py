"""Table-level SQL allow-listing (``allowed_tables`` - see apikeys.py's module docstring), for the five
dialects sqlglot can parse (see ``_DIALECT_MAP``). Unlike sqlflow.py's best-effort, never-raises table
extraction for the Access tab's visualization, this one is a security check: a query whose tables can't be
verified - an unsupported dialect, a parse failure - must be rejected, not silently let through.

Extraction walks the parsed statement keeping track of which CTEs are visible where (``_real_tables``), not
``sqlglot.optimizer.scope.build_scope()`` - that returns None entirely for DELETE/UPDATE/INSERT (verified against a
real sqlglot install), which would silently miss a write statement's own target table. A bare name refers to a CTE
only where SQL says it does: in the statement after its WITH, in the CTEs defined after it - and in its own body
only under WITH RECURSIVE. Anywhere else, and always when qualified (``public.secret``), it's the table: dropping
every table that merely shared a CTE's name let `WITH secret AS (SELECT * FROM secret) SELECT * FROM secret` past a
key allowed only `orders` (fixed 2026-10-15).

Names are matched **qualified** (ADR 0026 for Trino; 0.43 for the rest): a reference's missing parts are filled from
the connection's defaults, and grants are qualified the same way (``qualify_grant``), so a grant of ``customer`` doesn't
match ``billing.customer``. Trino's names are ``catalog.schema.table``, since one connection federates many catalogs.
Every other dialect's are ``schema.table`` - the schema being MySQL's or ClickHouse's database, PostgreSQL's or
DuckDB's schema, SQLite's attached database - with a reference's catalog, where the dialect has one, kept as a third
part (``memory.main.orders``) so it only matches a grant naming it. What an unqualified name resolves to is the
connection's default (``engine._table_defaults``); on PostgreSQL, where that depends on ``search_path``, a
table-restricted call pins ``search_path`` to it (runners.py). Names are folded the way each database compares
them (``_fold``), never harder - folding two distinct tables together would let one grant reach both. SQLite,
DuckDB and Trino are case-insensitive, so names lowercase; PostgreSQL lowercases an unquoted name and keeps a
quoted ``"Customer"``'s case; ClickHouse and MySQL keep case (a MySQL table name is case-sensitive wherever
``lower_case_table_names=0`` - the default on Linux - which can't be known here, so the safe side is taken, at the
cost of a grant possibly needing the reference's case on a case-insensitive server). A grant names its table in
that same case; a quoted PostgreSQL table is granted by quoting it in the grant too (``"Customer"``).

A table-valued function names no table, so one that reads data - DuckDB's ``read_parquet(...)``, ``read_csv(...)``,
``glob(...)``, a ClickHouse ``url(...)`` - is refused outright for a table-restricted key; only pure generators
(``range``, ``numbers``, ``generate_series``, ``unnest``) pass. So is an ordinary function that reads a table or a file
named by its arguments (``_READERS``): PostgreSQL's ``table_to_xml('secret')``, ClickHouse's ``joinGet``, MySQL's
``LOAD_FILE``. A function someone created in the database is not known here, and reads whatever it was written to -
so a key with ``refuse_unknown_functions`` (F-02, 2026-12-17) runs ``strict``: any function sqlglot doesn't model as
a built-in (it comes back ``exp.Anonymous``) is refused too. Off by default, since a dialect function sqlglot doesn't
model is refused with it; the database account's own privileges are the control that always holds (THREAT_MODEL.md).
"""
import functools

from . import sqltools
from .errors import ApiError

_DIALECT_MAP = {'mysql': 'mysql', 'postgres': 'postgres', 'clickhouse': 'clickhouse',
                'sqlite': 'sqlite', 'duckdb': 'duckdb', 'trino': 'trino'}  # kept in sync with sqlflow.py's own map

# Dialects whose identifiers are case-insensitive, so a name folds to lowercase to match whatever case it's written
# in. Every other dialect is case-sensitive to some degree (see _fold()), where lowercasing would fold two distinct
# tables into one grant - the case-folding hole fixed 2026-12-16.
_CASE_INSENSITIVE = {'sqlite', 'duckdb', 'trino'}


def _fold(name, quoted, dialect):
    """Fold an identifier to the form its database compares it by, so two names match here only where the server
    treats them as one table - never folding more than the server does. SQLite, DuckDB and Trino are case-insensitive,
    so a name lowercases. PostgreSQL lowercases an unquoted name and keeps a quoted one's case (``"Customer"`` is a
    table distinct from ``customer``). ClickHouse is case-sensitive; so are MySQL's table names wherever
    ``lower_case_table_names=0`` (the default on Linux) - that setting can't be known here, so case is kept, the safe
    side even if a case-insensitive server then needs a grant in the reference's own case."""
    if dialect in _CASE_INSENSITIVE:
        return name.lower()
    if dialect == 'postgres':
        return name if quoted else name.lower()
    return name  # mysql, clickhouse: compared case-sensitively


def _fold_grant_part(part, dialect):
    """Fold one dotted part of an ``allowed_tables`` grant. A part wrapped in double quotes names a quoted identifier,
    its case kept on PostgreSQL - the way ``"Customer"`` must be written to grant an ORM's quoted table; any other
    part folds the way an unquoted reference would (``_fold``)."""
    if len(part) >= 2 and part.startswith('"') and part.endswith('"'):
        return _fold(part[1:-1], True, dialect)
    return _fold(part, False, dialect)


def extract_tables(sql, dialect, default_catalog=None, default_schema=None, strict=False):
    """The real base tables ``sql`` touches, case-folded per dialect - see _extract_tables(). Cached: the answer is a
    pure function of these five arguments, and a saved query's SQL never changes between calls, so parsing it again on
    every call of a table-restricted key was wasted work. A frozenset, so no caller can change the cached answer; a
    query that is refused isn't cached and raises again each time. ``strict`` (F-02, a key's own
    ``refuse_unknown_functions``): also refuse any function QueryAPIGate doesn't recognise, since a function the
    database defines is opaque and reads whatever it was written to - what the allow-list can't see."""
    return _extract_tables(sql, dialect, default_catalog, default_schema, strict)


@functools.lru_cache(maxsize=1024)  # bounded: varied ad-hoc SQL from a table-restricted key can't grow it
def _extract_tables(sql, dialect, default_catalog, default_schema, strict=False):
    """The real base tables ``sql`` touches, each case-folded the way its dialect compares identifiers (``_fold``) -
    or raises ApiError if that can't be determined for
    this dialect or this specific query. A failure here must reject the query, never degrade quietly the
    way sqlflow.py's own extraction does for its visualization - see the module docstring.

    Each table comes back **qualified**, the parts a reference leaves out filled from the connection's defaults
    (``default_catalog``/``default_schema``): ``catalog.schema.table`` for ``trino``, so `orders`, `sf1.orders` and
    `hive.sf1.orders` are distinguished; ``schema.table`` for every other dialect, so `customer` (the connection's
    database or schema) and `billing.customer` are - with a reference's own catalog kept as a third part. Match the
    result against grants run through ``qualify_grant()`` with the same defaults and dialect."""
    if dialect not in _DIALECT_MAP:
        raise ApiError(f"Table access restrictions aren't supported for '{dialect}' connections yet", 403,
                       code='table_check_unsupported')
    try:
        import sqlglot
        from sqlglot import exp
    except ImportError:
        raise ApiError('Table access restrictions need the "sqlglot" package - '
                       'run `pip install "queryapigate[flow]"`', 500, code='table_check_unavailable') from None
    sqlglot_dialect = _DIALECT_MAP[dialect]

    def parse(text):
        try:
            return sqlglot.parse_one(text, read=sqlglot_dialect)
        except Exception:
            raise ApiError('This query could not be analyzed to enforce its table access restrictions', 403,
                           code='table_check_failed') from None
    text = sqltools.checkable(sql, dialect)
    if text is None:
        raise ApiError('This query names something in U&"..." escapes, which can\'t be analyzed to enforce its table '
                       'access restrictions', 403, code='table_check_failed')
    parsed = parse(text)
    if isinstance(parsed, exp.Command) and sqltools.first_keyword(text, dialect) == 'explain':
        explained = sqltools.explained_statement(text, dialect)
        parsed = parse(explained)  # what it plans (sqlglot can't parse EXPLAIN here)
        if dialect == 'mysql' and not isinstance(parsed, _statements(exp)):
            parsed = parse(f'DESCRIBE {explained}')  # MySQL's `EXPLAIN customer` (older sqlglot keeps it as text)
    if not isinstance(parsed, _statements(exp)) or parsed.find(*_opaque(exp)):
        raise ApiError("This API key may only query its allowed tables - this kind of statement doesn't name the "
                       "tables it reads in a way that can be checked, so it isn't allowed", 403,
                       code='table_check_failed')
    reader = reads_elsewhere(parsed)
    if reader:
        raise ApiError(f'This API key may only query its allowed tables - {reader}() reads what its arguments name, '
                       "which the allow-list can't see, so it isn't allowed", 403, code='table_not_allowed')
    for source in [*parsed.find_all(exp.Table), *parsed.find_all(exp.Lateral)]:
        function = source.this
        if isinstance(function, exp.Func) and not _is_generator(function):
            name = function.sql_name().lower() if not isinstance(function, exp.Anonymous) else function.name.lower()
            raise ApiError(f'This API key may only query its allowed tables - a table function such as {name}() '
                           "reads data the allow-list can't see, so it isn't allowed", 403, code='table_not_allowed')
    if strict:  # F-02: a function the database defines is opaque - refuse any sqlglot doesn't recognise as a builtin
        for function in parsed.find_all(exp.Anonymous):
            if not _is_generator(function):
                raise ApiError(f"This API key may only query its allowed tables - the function {function.name.lower()}"
                               "() is not one QueryAPIGate recognises, so what it reads can't be checked and it isn't "
                               'allowed', 403, code='table_not_allowed')
    def part(ident, default):  # fold a Table node's part (its catalog/db/name Identifier), or the default if it's bare
        if isinstance(ident, exp.Identifier):
            return _fold(ident.this, ident.quoted, dialect)
        return _fold(default or '', False, dialect)
    if dialect == 'trino':
        def qualify(node):  # fully-qualified catalog.schema.table, defaults filling what the reference omits
            return f'{part(node.args.get("catalog"), default_catalog)}.' \
                   f'{part(node.args.get("db"), default_schema)}.{part(node.this, None)}'
    else:
        def qualify(node):  # schema.table, the default schema filling a bare name; a stated catalog stays a part
            schema = f'{part(node.args.get("db"), default_schema)}.{part(node.this, None)}'
            catalog = node.args.get('catalog')
            return f'{part(catalog, None)}.{schema}' if catalog else schema
    try:
        return frozenset(_real_tables(parsed, frozenset(), qualify))
    except RecursionError:  # nested deeper than can be walked: refused, never let through
        raise ApiError('This query could not be analyzed to enforce its table access restrictions', 403,
                       code='table_check_failed') from None


def qualify_grant(name, default_catalog, default_schema, dialect='trino'):
    """An ``allowed_tables`` grant qualified as extract_tables() qualifies a reference, so the two match: on Trino,
    ``table``, ``schema.table`` or ``catalog.schema.table`` filled to ``catalog.schema.table``; on every other dialect,
    a bare ``table`` filled to ``schema.table`` with the connection's default schema, and a qualified one kept. Each
    part is folded the way ``extract_tables`` folds a reference (``_fold_grant_part``), so the two match."""
    parts = [_fold_grant_part(p, dialect) for p in name.split('.')]
    if dialect != 'trino':
        return '.'.join(parts) if len(parts) > 1 else f'{_fold(default_schema or "", False, dialect)}.{parts[0]}'
    if len(parts) == 1:
        parts = [_fold(default_catalog or '', False, dialect), _fold(default_schema or '', False, dialect), parts[0]]
    elif len(parts) == 2:
        parts = [_fold(default_catalog or '', False, dialect), *parts]
    return '.'.join(parts[-3:])


# Functions, not table functions, that read a table, a query's result or a file their arguments name - in the databases
# allowed_tables works on. By prefix where a family shares one.
_READERS = {'query_to_xml', 'query_to_xmlschema', 'query_to_xml_and_xmlschema', 'table_to_xml', 'table_to_xmlschema',
            'table_to_xml_and_xmlschema', 'schema_to_xml', 'schema_to_xmlschema', 'schema_to_xml_and_xmlschema',
            'database_to_xml', 'database_to_xmlschema', 'database_to_xml_and_xmlschema', 'cursor_to_xml',
            'cursor_to_xmlschema', 'ts_stat', 'ts_rewrite', 'loread', 'lo_get', 'lo_export', 'lo_import',  # PostgreSQL
            'load_file',  # MySQL
            'file', 'hascolumnintable', 'catboostevaluate',  # ClickHouse
            'query', 'query_table', 'read_text', 'read_blob',  # DuckDB
            'readfile', 'writefile', 'load_extension', 'edit', 'fts3_tokenizer'}  # SQLite
_READER_PREFIXES = ('dblink', 'pg_read_', 'pg_ls_', 'pg_stat_file', 'pg_logical_', 'joinget', 'dictget', 'dicthas',
                    'dictisin')


def reads_elsewhere(parsed):
    """The name of a function in a parsed statement that reads what its arguments name (_READERS), or None."""
    from sqlglot import exp
    for function in parsed.find_all(exp.Func):
        name = (function.name if isinstance(function, exp.Anonymous) else function.sql_name()).lower()
        if name in _READERS or name.startswith(_READER_PREFIXES):
            return name
    return None


def real_tables(parsed, qualify):
    """The tables a parsed statement names that aren't references to one of its CTEs, each as ``qualify(table node)``
    returns it - the scoping walk extract_tables() checks with, for a caller that wants the names its own way
    (sqlflow.py keeps them as written, for the Console's Flow tab). May raise RecursionError if nested too deep."""
    return _real_tables(parsed, frozenset(), qualify)


def _cte_key(identifier):
    """What a name must match to be a CTE's: an unquoted name case-insensitively, a quoted one exactly - and never one
    quoted the other way. In PostgreSQL `"Customer"` is not the CTE `customer` but a real table, which matching
    case-insensitively let through: `WITH customer AS (SELECT 1) SELECT * FROM "Customer"` named no table (fixed in
    0.43). Where quoting doesn't make a name case-sensitive, the mismatch counts the reference as a table - a
    refusal at worst, never a table let through."""
    from sqlglot import exp
    if isinstance(identifier, exp.Identifier):
        return (True, identifier.this) if identifier.quoted else (False, identifier.this.lower())
    return (False, str(identifier or '').lower())


def _real_tables(node, visible, qualify):
    """The tables under ``node`` that aren't references to a CTE in ``visible`` (_cte_key()s) - see the module
    docstring for the scoping rule. ``qualify`` turns a real table node into the name it is matched by (see
    _extract_tables())."""
    from sqlglot import exp
    if isinstance(node, exp.Table):
        # the CTE-shadowing rule is on the bare name; a CTE is never catalog/schema-qualified
        if not node.name or (_cte_key(node.this) in visible and not node.args.get('db')
                             and not node.args.get('catalog')):
            return set()
        return {qualify(node)} | _children(node, visible, qualify)
    if isinstance(node, exp.In):  # SQLite and ClickHouse: `id IN secret` reads that table; sqlglot sees a column
        field = node.args.get('field')
        if isinstance(field, exp.Identifier):  # as the oldest sqlglot supported gives it
            field = exp.Column(this=field.copy())
        if isinstance(field, exp.Column) and isinstance(field.this, exp.Identifier):
            named = exp.Table(this=field.this, db=field.args.get('table'), catalog=field.args.get('db'))
            return _real_tables(named, visible, qualify) | _children(node, visible, qualify, skip=node.args['field'])
    found = set()
    with_ = sqltools.sqlglot_arg(node, 'with') if isinstance(node, exp.Expression) else None
    if isinstance(with_, exp.With):
        ctes = [(_cte_key(cte.args['alias'].this if cte.args.get('alias') else cte.alias_or_name), cte.this)
                for cte in with_.expressions]
        if with_.args.get('recursive'):
            visible = visible | {name for name, _ in ctes}
            for _, body in ctes:
                found |= _real_tables(body, visible, qualify)
        else:
            for name, body in ctes:  # each body sees the CTEs before it, not itself or those after
                found |= _real_tables(body, visible, qualify)
                visible = visible | {name}
    return found | _children(node, visible, qualify, skip=with_)


def _children(node, visible, qualify, skip=None):
    found = set()
    for child in node.iter_expressions():
        if child is not skip:
            found |= _real_tables(child, visible, qualify)
    return found


def _statements(exp):
    """The statements whose tables can be read off their parse: queries and data changes, DDL naming its table, and
    MySQL's EXPLAIN/DESCRIBE of one. Any other root - SHOW CREATE TABLE, SET, USE, ATTACH, PRAGMA, CALL, PREPARE and
    EXECUTE, DECLARE and FETCH, or a statement sqlglot only keeps as text - can read or reroute tables the check can't
    see, so a table-restricted key may not run it. Names looked up: they differ across the sqlglot versions supported
    (AlterTable became Alter)."""
    names = ('Query', 'Values', 'Insert', 'Update', 'Delete', 'Merge', 'Copy', 'Describe', 'Create', 'Drop', 'Alter',
             'AlterTable', 'TruncateTable')
    return tuple(getattr(exp, name) for name in names if hasattr(exp, name))


def _opaque(exp):
    """Nodes that, anywhere in a statement, stand for something the check can't see into."""
    names = ('Command', 'Show', 'Set', 'Use', 'Pragma', 'Attach', 'Detach')
    return tuple(getattr(exp, name) for name in names if hasattr(exp, name))


# Table functions that only generate values - no data to restrict - and so stay usable with allowed_tables.
_GENERATORS = {'numbers', 'range', 'generate_series', 'system_range', 'unnest', 'generate_subscripts'}


def _is_generator(function):
    from sqlglot import exp
    # ExplodingGenerateSeries is newer than the oldest sqlglot supported (25.2) - looked up, not assumed
    generators = tuple(getattr(exp, name) for name in ('GenerateSeries', 'ExplodingGenerateSeries', 'Unnest')
                       if hasattr(exp, name))
    if isinstance(function, generators):
        return True
    return isinstance(function, exp.Anonymous) and function.name.lower() in _GENERATORS
