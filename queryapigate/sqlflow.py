"""Best-effort table/join extraction from a saved query's SQL, via `sqlglot`.

This is purely for the Access tab's "Query flow" visualization - it is never consulted by
sqltools.validate_sql or anything on the execution path, and it must never raise: a parse
failure just means the visualization shows nothing for that query, not a broken screen.
"""
import re

from . import sqltools

# sqlglot's dialect names for the dialects this project can meaningfully parse. H2 and JDBC
# connections can point at any vendor's SQL over a generic bridge - there is no "generic JDBC"
# sqlglot dialect to guess at, so those (and mongo, which has no SQL at all) are left out on
# purpose, not as a gap to fill later.
_DIALECT_MAP = {'mysql': 'mysql', 'postgres': 'postgres', 'clickhouse': 'clickhouse',
                'sqlite': 'sqlite', 'duckdb': 'duckdb', 'trino': 'trino'}


def pretty_print(sql, dialect):
    """A real, sqlglot-formatted rendering of `sql`, or None when that isn't possible - an
    unsupported dialect, a legacy `{name}` placeholder (sqlglot has no notion of this project's
    own text-substitution convention and misparses it as a struct literal - a bound `:name`
    parameter needs no such care, since sqlglot parses and round-trips it natively), or a query
    sqlglot can't parse or print. Never raises."""
    if dialect not in _DIALECT_MAP or sqltools._BRACE_RE.search(sql):
        return None
    try:
        import sqlglot
    except ImportError:
        return None
    from sqlglot import exp
    sqlglot_dialect = _DIALECT_MAP[dialect]

    def as_written(node):
        # a bound :name, printed as written: each dialect's own form - PostgreSQL's %(name)s (sqlglot 30), DuckDB's
        # $name, ClickHouse's {name: } - isn't what QueryAPIGate binds, so formatted SQL saved back would break
        return exp.var(f':{node.name}') if isinstance(node, exp.Placeholder) and node.name else node
    try:
        parsed = sqlglot.parse_one(sql, read=sqlglot_dialect).transform(as_written)
        return parsed.sql(dialect=sqlglot_dialect, pretty=True)
    except Exception:
        return None


def extract_flow(sql, dialect):
    """Return {'tables': [name, ...], 'sources': [{'catalog', 'schema', 'table'}, ...],
    'joins': [{'left', 'right', 'type', 'on'}, ...], 'formatted', 'error'}.

    `tables` is every table name in the statement, CTE names included, bare. `sources` is the real tables it reads,
    each with the schema (or database) and catalog it was named with - None where the SQL leaves them to the
    connection - and no CTEs, in the order the SQL names them: what the Console's Flow tab draws.

    `error` is set (and tables/joins/formatted are empty/None) whenever real analysis isn't
    possible - an unsupported dialect, sqlglot missing, or a query sqlglot can't parse - and is
    meant to be shown to the user as a plain explanatory line, never as a failure. `formatted` can
    independently be None even when tables/joins succeeded - see pretty_print().
    """
    if dialect not in _DIALECT_MAP:
        return {'tables': [], 'sources': [], 'joins': [], 'formatted': None,
                'error': f"SQL analysis isn't available for '{dialect}' connections"}
    try:
        import sqlglot
        from sqlglot import exp
    except ImportError:
        return {'tables': [], 'sources': [], 'joins': [], 'formatted': None, 'error': 'sqlglot is not installed'}

    sqlglot_dialect = _DIALECT_MAP[dialect]
    try:
        parsed = sqlglot.parse_one(sqltools.substitute_placeholders(sql, dialect), read=sqlglot_dialect)
    except Exception:
        return {'tables': [], 'sources': [], 'joins': [], 'formatted': None, 'error': 'Could not analyze this query'}

    tables = []
    seen = set()
    for table in parsed.find_all(exp.Table):
        name = table.name
        if name and name not in seen:
            seen.add(name)
            tables.append(name)

    def table_name(node):
        return node.name if isinstance(node, exp.Table) else node.alias_or_name

    joins = []
    for select in parsed.find_all(exp.Select):
        from_ = sqltools.sqlglot_arg(select, 'from')
        prev = table_name(from_.this) if from_ else None
        for join in select.args.get('joins') or []:
            right = table_name(join.this)
            on = join.args.get('on')
            kind = (join.kind or join.side or '').upper()
            joins.append({'left': prev, 'right': right, 'type': (kind + ' JOIN').strip(),
                          'on': on.sql(dialect=sqlglot_dialect)[:200] if on else ''})
            prev = right

    return {'tables': tables, 'sources': _sources(parsed, sql), 'joins': joins,
            'formatted': pretty_print(sql, dialect), 'error': None}


def _sources(parsed, sql):
    """The real tables `parsed` reads, as {'catalog', 'schema', 'table'} with the parts named in the SQL (None where it
    leaves one to the connection), CTEs left out (tableguard's scoping walk), in the order the SQL names them. Empty if
    the statement is nested too deep to walk."""
    from . import tableguard
    text = sql.lower()

    def key(node):
        return (node.catalog or None, node.db or None, node.name)
    try:
        found = tableguard.real_tables(parsed, key)
    except RecursionError:
        return []

    def where(k):  # the SQL's own order: where the table's name first appears (sqlglot 25 keeps no positions)
        found_at = re.search(r'(?<![\w$])' + re.escape(k[2].lower()) + r'(?![\w$])', text)
        return (found_at.start() if found_at else len(text), k[2])
    return [{'catalog': catalog, 'schema': schema, 'table': table}
            for catalog, schema, table in sorted(found, key=where)]
