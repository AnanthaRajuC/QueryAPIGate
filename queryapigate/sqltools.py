"""Pure SQL text handling: validation, pagination, and parameter substitution/binding."""
import datetime
import decimal
import math
import re

from . import config
from .errors import ApiError

# Quoted strings, quoted identifiers and comments - text inside these is never inspected.
#
# Two variants exist because MySQL and ClickHouse honour a C-style backslash escape inside '...' and "..."
# string literals by default (\' does not close the string), while PostgreSQL, SQLite and H2 do not (under
# their standard/default settings, a quote only escapes via doubling, '' or ""). Using the doubling-only
# rule for a backslash-honouring database under-counts how long a string stays open: a value ending in an
# odd number of backslashes before a quote can make that database treat what we consider "outside the
# string" as still inside it, or vice versa, letting a semicolon or a second statement hide from this
# guard's semicolon check while the database executes it as separate, live SQL. This was verified against
# real MySQL and ClickHouse servers, see tests/test_sql_guard_fuzz.py. `--` comments also require the
# character after `--` to be whitespace or end of input, matching real SQL comment syntax; a bare `--x`
# is not a comment to any of our dialects and must stay visible to this guard.
_COMMENT = r'--(?=[ \t\n]|\Z)[^\n]*|/\*.*?\*/'
_ANSI_LITERAL = rf"'(?:[^']|'')*'|\"(?:[^\"]|\"\")*\"|`(?:[^`]|``)*`|{_COMMENT}"
_BACKSLASH_LITERAL = rf"'(?:[^'\\]|\\.|'')*'|\"(?:[^\"\\]|\\.|\"\")*\"|`(?:[^`]|``)*`|{_COMMENT}"
_ANSI_LITERALS_RE = re.compile(_ANSI_LITERAL, re.S)
_BACKSLASH_LITERALS_RE = re.compile(_BACKSLASH_LITERAL, re.S)
# Dialects whose string literals honour backslash escapes (\') by default - see the comment above.
BACKSLASH_ESCAPE_DIALECTS = frozenset({'mysql', 'clickhouse'})
# A ":name" marker, skipping literals and Postgres "::" casts. Built per dialect for the same reason.
_PARAM_DIALECT_LITERALS = ((None, _ANSI_LITERAL), *((d, _BACKSLASH_LITERAL) for d in BACKSLASH_ESCAPE_DIALECTS))
_PARAM_RE = {dialect: re.compile(rf'(?P<skip>{literal}|::)|:(?P<name>[A-Za-z_]\w*)', re.S)
            for dialect, literal in _PARAM_DIALECT_LITERALS}
_BRACE_RE = re.compile(r'\{(\w+)\}')
# A statement's own trailing row window, in every form the paginated dialects accept: LIMIT n [OFFSET m],
# LIMIT ALL, MySQL/SQLite/ClickHouse's LIMIT m, n (offset first), OFFSET m [ROWS] alone, and the SQL-standard
# [OFFSET m ROWS] FETCH {FIRST|NEXT} [n] {ROW|ROWS} ONLY. Each number may instead be a bound :parameter.
# Matched against the statement with its literals and comments masked (see _window_mask()), never the raw text.
_N = r'(\d+|:[A-Za-z_]\w*)'
_TRAILING_WINDOW_RES = (
    ('offset_count', re.compile(rf'\s+LIMIT\s+{_N}\s*,\s*{_N}\s*$', re.I)),
    ('limit_offset', re.compile(rf'\s+LIMIT\s+(?:{_N}|ALL)(?:\s+OFFSET\s+{_N}(?:\s+ROWS?)?)?\s*$', re.I)),
    ('offset_fetch', re.compile(
        rf'\s+OFFSET\s+{_N}(?:\s+ROWS?)?(?:\s+FETCH\s+(?:FIRST|NEXT)\s+{_N}?\s*ROWS?\s+ONLY)?\s*$', re.I)),
    ('fetch', re.compile(rf'\s+FETCH\s+(?:FIRST|NEXT)\s+{_N}?\s*ROWS?\s+ONLY\s*$', re.I)),
)
_SAFE_TEXT_RE = re.compile(r'^[\w\s.,:@%+/\-]*$')

READ_ONLY_STATEMENTS = ('select', 'with', 'show', 'describe', 'desc', 'explain', 'values', 'table')


def _literals_re(dialect):
    return _BACKSLASH_LITERALS_RE if dialect in BACKSLASH_ESCAPE_DIALECTS else _ANSI_LITERALS_RE


def _param_re(dialect):
    return _PARAM_RE[dialect] if dialect in _PARAM_RE else _PARAM_RE[None]


def substitute_placeholders(sql, dialect):
    """Replace this project's own `:name`/`{name}` parameter markers with a harmless literal - for handing
    SQL text to a strict external parser (sqlglot, via sqlflow.py/tableguard.py) that has no notion of
    either marker convention and would otherwise misparse or reject them. Only the query's structure matters
    to those callers, never the values."""
    sql = _param_re(dialect).sub(lambda m: '1' if m.group('name') else m.group(0), sql)
    return _BRACE_RE.sub('1', sql)


def first_keyword(sql, dialect=None):
    match = re.match(r'[\s(]*([A-Za-z]+)', _literals_re(dialect).sub(' ', sql))
    return match.group(1).lower() if match else ''


# Data-changing statements that can hide inside one whose first keyword reads as read-only: a writable CTE
# (`WITH d AS (DELETE ... RETURNING *) SELECT ...` - PostgreSQL, DuckDB, SQLite, MySQL), and `MERGE INTO` /
# `REPLACE INTO`. MERGE and REPLACE only with INTO, so ClickHouse's merge() table function and replace() don't count;
# a locking `FOR UPDATE` / `FOR NO KEY UPDATE` clause is removed first.
_EMBEDDED_WRITE_RE = re.compile(r'\b(insert|update|delete)\b|\b(merge|replace)\s+into\b', re.IGNORECASE)
_LOCKING_RE = re.compile(r'\bfor\s+(?:no\s+key\s+)?update\b', re.IGNORECASE)
_SELECT_INTO_RE = re.compile(r'\binto\b', re.IGNORECASE)
# EXPLAIN's own options, before the statement it explains: ANALYZE (which *runs* it, in PostgreSQL, DuckDB, H2 and
# MySQL), VERBOSE, SQLite's QUERY PLAN, ClickHouse's PLAN/PIPELINE/AST/SYNTAX/ESTIMATE, MySQL's FORMAT=..., (...).
_EXPLAIN_RE = re.compile(r'\s*explain\b(?:\s*\([^)]*\)|\s+(?:analy[sz]e|verbose|query\s+plan|plan|pipeline|ast|syntax|'
                         r'estimate|extended|format\s*=?\s*\w+))*', re.IGNORECASE)
# What a statement explained by EXPLAIN may begin with and still be a write; anything else after EXPLAIN (MySQL's
# `EXPLAIN customers`, a table) is a read.
_WRITE_KEYWORDS = {'insert', 'update', 'delete', 'merge', 'replace', 'upsert', 'copy', 'create', 'drop', 'alter',
                   'truncate', 'attach', 'detach', 'grant', 'revoke', 'call', 'do', 'set', 'reset', 'install', 'load',
                   'vacuum', 'checkpoint', 'export', 'import', 'pragma'}


def write_operations(sql, dialect=None):
    """The write operations a statement performs - empty for a read. Its first keyword when that isn't a read-only
    statement; otherwise any data change hidden behind one (a writable CTE, the statement `EXPLAIN ANALYZE` runs, a
    `SELECT ... INTO`). Literals, quoted names and comments are ignored, so a word inside one never counts."""
    masked = _literals_re(dialect).sub(' ', sql)
    keyword = first_keyword(sql, dialect)
    if keyword == 'explain':
        inner = _EXPLAIN_RE.sub('', masked, count=1)
        inner_keyword = first_keyword(inner, dialect)
        if inner_keyword == 'explain':
            # No database runs EXPLAIN EXPLAIN: refused as a write (fails closed) rather than looked into again - each
            # level was a recursion re-scanning the whole text, so thousands of them raised RecursionError (fuzzing).
            return {'explain'}
        if inner_keyword in READ_ONLY_STATEMENTS:
            return write_operations(inner, dialect)
        return {inner_keyword} if inner_keyword in _WRITE_KEYWORDS else set()
    if keyword not in READ_ONLY_STATEMENTS:
        return {keyword} if keyword else set()
    if keyword in ('show', 'describe', 'desc'):
        return set()
    unlocked = _LOCKING_RE.sub(' ', masked)
    found = {(match.group(1) or match.group(2)).lower() for match in _EMBEDDED_WRITE_RE.finditer(unlocked)}
    if not found and _SELECT_INTO_RE.search(unlocked):
        found.add('select into')  # a new table (PostgreSQL), a file on the server (MySQL's INTO OUTFILE)
    return found


def is_read_only(sql, dialect=None):
    """Whether a statement only reads - by write_operations(), the same rule validate_sql() enforces."""
    return not write_operations(sql, dialect)


def is_paginated(sql, dialect=None):
    """Whether the runner should append its own LIMIT/OFFSET. Always False for a generic 'jdbc' connection:
    that syntax is not portable across arbitrary vendors (Oracle and SQL Server use OFFSET/FETCH, not
    LIMIT), so paging for those connections instead falls back to fetching the window and slicing it in
    Python - correct for any vendor, just not server-side-optimal. See runners._JDBC.

    Never a WITH that writes, either - `WITH p AS (INSERT ... RETURNING id) INSERT INTO child ...` (a parent row and
    its children in one statement): a LIMIT after its INSERT is a syntax error. A SELECT is checked by its keyword
    alone, so the reads' hot path does no more than before."""
    if dialect == 'jdbc':
        return False
    keyword = first_keyword(sql, dialect)
    return keyword == 'select' or (keyword == 'with' and not write_operations(sql, dialect))


def validate_sql(sql, dialect=None, allow_writes=None, allowed_write_ops=None, allowed_tables=None,
                 default_catalog=None, default_schema=None):
    """Normalise a client-supplied statement and enforce the single-statement/read-only rules.

    ``dialect`` should be the target connection's ``db`` value, so literals are read with the rules that
    database actually applies (see the module docstring above _ANSI_LITERAL). ``allow_writes`` defaults to
    the server-wide setting; a caller may pass an already-narrower effective value (e.g. a scoped API key
    without write access) but never a more permissive one - see ``engine.execute_sql``.

    ``allowed_write_ops`` (a key's own grant - see apikeys.py's module docstring) narrows *which* write
    statements are allowed once writes are otherwise permitted - e.g. INSERT but not DELETE/DROP on the
    same key. It never restricts a read-only statement, only a write one; ``None`` (the default) means no
    such narrowing, exactly today's behaviour.

    ``allowed_tables`` (a key's own grant, BACKLOG #21) narrows *which tables* a statement may touch -
    checked via tableguard.extract_tables(), which raises ApiError itself when a query's tables can't be
    verified for this dialect (only mysql/postgres/clickhouse/sqlite/duckdb are supported - see
    tableguard.py) rather than letting an unverifiable query through unchecked. ``None`` (the default) means
    no such narrowing.
    """
    if not isinstance(sql, str) or not sql.strip():
        raise ApiError('SQL query is missing', code='sql_required')
    sql = sql.strip()
    end = len(sql)  # trailing whitespace and semicolons, from the end: `[\s;]+$` was quadratic in a long inner run
    while end and (sql[end - 1] == ';' or sql[end - 1].isspace()):
        end -= 1
    sql = sql[:end]
    if ';' in _literals_re(dialect).sub(' ', sql):
        raise ApiError('Only a single SQL statement can be executed at a time', code='multiple_statements')
    # Every write the statement performs - including one hidden behind a read-only first keyword (a writable CTE,
    # EXPLAIN ANALYZE, SELECT ... INTO), which DuckDB, H2 and JDBC connections would otherwise run: they are opened
    # read-write, so this check is their only lock.
    writes = write_operations(sql, dialect)
    if not (config.allow_writes() if allow_writes is None else allow_writes):
        if writes or '/*!' in sql:
            raise ApiError('Only read-only statements (SELECT, WITH, SHOW, DESCRIBE, EXPLAIN) are allowed - not one '
                           f"that writes ({', '.join(sorted(writes)) or 'an executable comment'}). "
                           'Set QUERYAPIGATE_ALLOW_WRITES=1 to lift this restriction.', 403, code='read_only')
    elif allowed_write_ops is not None:
        if writes - set(allowed_write_ops):
            raise ApiError(f"This API key may only perform these write operations: "
                           f"{', '.join(sorted(allowed_write_ops))}.", 403, code='write_op_not_allowed')
    if allowed_tables is not None:
        from . import tableguard  # deferred: keeps this module's own import surface as light as today
        found = tableguard.extract_tables(sql, dialect, default_catalog, default_schema)  # unless this is used
        # Names come back qualified (schema.table; Trino's catalog.schema.table); qualify the grants the same way so a
        # bare grant doesn't match the same table name in another schema, database or catalog.
        allowed = {tableguard.qualify_grant(g, default_catalog, default_schema, dialect) for g in allowed_tables}
        forbidden = found - allowed
        if forbidden:
            raise ApiError(f"This API key may only query these tables: {', '.join(sorted(allowed))}. "
                           f"Forbidden: {', '.join(sorted(forbidden))}.", 403, code='table_not_allowed')
    return sql


def sqlglot_arg(node, name):
    """A parsed sqlglot node's `name` argument (`with`, `from`), under either spelling: sqlglot 30 renamed the ones
    that are Python keywords to `with_`, `from_`. Reading the old name alone finds nothing there - a statement's CTEs
    or FROM clause silently missing from what a check walks."""
    value = node.args.get(name)
    return value if value is not None else node.args.get(f'{name}_')


def explained_statement(sql, dialect=None):
    """The statement an EXPLAIN plans: ``sql`` after its EXPLAIN and options (_EXPLAIN_RE), found on the comment- and
    literal-masked text, so the word in a comment or a string never counts - or ``sql`` as it is, if it isn't one."""
    match = _EXPLAIN_RE.match(_window_mask(sql, dialect))
    return sql[match.end():] if match else sql


def _window_mask(sql, dialect):
    """`sql` with the same length, comments turned into spaces and string literals/quoted identifiers into a
    filler no window pattern matches - so a trailing comment never hides a LIMIT, and a LIMIT-looking piece of
    a string is never taken for one."""
    def mask(match):
        text = match.group(0)
        return ' ' * len(text) if text.startswith(('--', '/*')) else '\0' * len(text)
    return _literals_re(dialect).sub(mask, sql)


def _window_value(token, params, clause):
    """A LIMIT/OFFSET operand as an integer: a literal, or a bound :parameter's value."""
    if not token.startswith(':'):
        return int(token)
    name = token[1:]
    value = (params or {}).get(name)
    if isinstance(value, bool) or not (isinstance(value, int) or (isinstance(value, str) and value.strip().isdigit())) \
            or int(value) < 0:
        raise ApiError(f'{clause} :{name} must be a non-negative whole number', code='param_invalid')
    return int(value)


def own_window(sql, dialect=None):
    """(sql, limit, offset): the statement without its own trailing row window (any form in _TRAILING_WINDOW_RES), and
    that window's operands, unresolved - each a (token, clause) pair, the token a literal's digits or a `:name`, the
    clause the keyword its error names. `limit` is None for no limit (none written, or LIMIT ALL), `offset` None for
    none written. A FETCH without a count is a limit of '1'. Split out of paginate() so the data plane's plans
    (dataplane.py, ADR 0028) carry the window as the statement wrote it, to be resolved per call."""
    masked = _window_mask(sql, dialect)
    for kind, pattern in _TRAILING_WINDOW_RES:
        match = pattern.search(masked)
        if not match:
            continue
        groups = [sql[match.start(i):match.end(i)] if match.start(i) != -1 else None
                  for i in range(1, pattern.groups + 1)]
        limit = offset = None
        if kind == 'offset_count':
            offset, limit = (groups[0], 'OFFSET'), (groups[1], 'LIMIT')
        elif kind == 'limit_offset':
            limit = (groups[0], 'LIMIT') if groups[0] else None  # LIMIT ALL: no limit
            offset = (groups[1], 'OFFSET') if groups[1] else None
        elif kind == 'offset_fetch':
            offset = (groups[0], 'OFFSET')
            if 'FETCH' in masked[match.start():].upper():
                limit = (groups[1], 'FETCH') if groups[1] else ('1', 'FETCH')
        else:  # fetch
            limit = (groups[0], 'FETCH') if groups[0] else ('1', 'FETCH')
        return sql[:match.start()], limit, offset
    return sql, None, None


def paginate(sql, limit, offset, params=None, dialect=None):
    """Apply the requested page window (`limit` rows from `offset`) *within* the statement's own row window.

    A statement that ends in its own LIMIT/OFFSET (any form in _TRAILING_WINDOW_RES) keeps meaning what its author
    wrote: "LIMIT 3" returns at most 3 rows however large the page, and paging moves through those rows only. The
    statement's window is replaced by the intersection of the two - offset `own_offset + offset`, at most
    `own_limit - offset` rows - so a caller's "one more row than the page" probe (has_more) is naturally false
    once the author's limit is reached. Without a window of its own, the page window is simply appended."""
    limit, offset = int(limit), int(offset)
    sql, own_limit, own_offset = own_window(sql, dialect)
    own_limit = None if own_limit is None else _window_value(*own_limit[:1], params, own_limit[1])
    own_offset = 0 if own_offset is None else _window_value(*own_offset[:1], params, own_offset[1])
    window = limit if own_limit is None else max(0, min(limit, own_limit - offset))
    if dialect == 'trino':  # Trino (ANSI order) wants OFFSET before LIMIT, not MySQL/Postgres's LIMIT ... OFFSET
        return f'{sql}\nOFFSET {own_offset + offset} LIMIT {window}'
    return f'{sql}\nLIMIT {window} OFFSET {own_offset + offset}'


# --------------------------------------------------------------------------------------
# Parameters
# --------------------------------------------------------------------------------------

def _check_value(name, value, dialect=None):
    if isinstance(value, str) and dialect == 'postgres' and '\x00' in value:
        # psycopg2 refuses it ("A string literal cannot contain NUL") - the caller's value, not the query, is wrong
        raise ApiError(f"Parameter '{name}' contains a NUL character, which PostgreSQL text can't hold",
                       code='param_invalid')
    if value is None or isinstance(value, (bool, str)):
        return
    if isinstance(value, (int, float)) and math.isfinite(value):
        return
    if isinstance(value, (decimal.Decimal, datetime.date, datetime.time, bytes)):
        return  # never a caller's (JSON has none): a cursor's, bound back as its driver handed it over (keyset.py)
    raise ApiError(f"Parameter '{name}' must be a string, finite number, boolean or null", code='param_invalid')


def fill_placeholders(sql, values):
    """Substitute ``{name}`` text placeholders (legacy style; prefer bound ``:name`` parameters).

    Because the value becomes part of the SQL text it is restricted to numbers, booleans and
    plain text so it cannot break out of the query. Only placeholders present in the SQL are
    validated, so the same dict can also carry values for bound parameters.
    """
    for key, value in values.items():
        token = f'{{{key}}}'
        if token not in sql:
            continue
        if isinstance(value, bool):
            text = 'TRUE' if value else 'FALSE'
        elif isinstance(value, (int, float)):
            if not math.isfinite(value):
                raise ApiError(f"Placeholder '{key}' must be a finite number", code='param_invalid')
            text = str(value)
        elif isinstance(value, str) and _SAFE_TEXT_RE.match(value) and '--' not in value:
            text = value
        else:
            raise ApiError(f"Placeholder '{key}' is substituted into the SQL text, so it must be a number, "
                           "boolean or a string containing only letters, digits, whitespace and . , : @ % + / - "
                           f"(use a bound :{key} parameter for arbitrary text)", code='param_invalid')
        sql = sql.replace(token, text)
    missing = sorted(set(_BRACE_RE.findall(sql)))
    if missing:
        raise ApiError(f"No value provided for placeholder(s): {', '.join(missing)}", code='param_required')
    return sql


def named_parameters(sql, dialect=None):
    """Names of the ``:name`` bound parameters used by ``sql``, in order of appearance."""
    return [m.group('name') for m in _param_re(dialect).finditer(sql) if m.group('name')]


def placeholder_names(sql, dialect=None):
    """Every parameter name ``sql`` uses - bound ``:name`` first, then ``{name}`` text placeholders - once each.

    app.py calls this without a dialect (bookkeeping: which declared parameters need a value, and the
    OpenAPI catalogue) even where a connection - and so a dialect - is known, because getting the dialect
    wrong here can only make that bookkeeping slightly inaccurate in a rare, contrived edge case; it never
    affects what SQL is actually sent to a database. The SQL that is actually executed always goes through
    engine.execute_sql -> validate_sql and runners.py's bind_parameters, both of which do receive the
    connection's real dialect. See the module docstring above _ANSI_LITERAL for why the dialect matters.
    """
    return list(dict.fromkeys(named_parameters(sql, dialect) + _BRACE_RE.findall(sql)))


_MARKERS = {'qmark': lambda name: '?', 'format': lambda name: '%s', 'pyformat': lambda name: f'%({name})s'}


def _bound_markers(sql, params, dialect):
    """The ``:name`` markers ``sql`` binds, each with its values - ``[(match, values)]`` - once every value is
    checked. A list parameter's value (a tuple: params.resolve()) is one value per item."""
    matches = [m for m in _param_re(dialect).finditer(sql) if m.group('name')]
    names = [m.group('name') for m in matches]
    missing = sorted(set(names) - set(params))
    if missing:
        raise ApiError(f"No value provided for parameter(s): {', '.join(missing)}", code='param_required')
    for name in set(names):
        value = params[name]
        if isinstance(value, tuple):
            if not value:
                raise ApiError(f"Parameter '{name}' is an empty list", code='param_invalid')
            for item in value:
                _check_value(name, item, dialect)
        else:
            _check_value(name, value, dialect)

    def values(name):
        value = params[name]
        return list(value) if isinstance(value, tuple) else [value]
    return [(match, values(match.group('name'))) for match in matches]


def bind_parameters(sql, params, style, dialect=None):
    """Rewrite ``:name`` markers into a driver's paramstyle and return ``(sql, args)``.

    ``style`` is 'qmark' (``?``, positional), 'format' (``%s``, positional) or 'pyformat'
    (``%(name)s``, mapping). Values never become part of the SQL text. Returns ``(sql, None)``
    when the statement has no parameters, so drivers do not apply ``%`` formatting to it.
    MySQL uses inline_parameters() instead.

    A list parameter's value (a tuple: params.resolve()) is one marker per item - ``IN (:ids)`` becomes
    ``IN (%s, %s, %s)`` - named ``<i>_<name>`` for pyformat, which no parameter's own name can be (none starts
    with a digit).
    """
    bound = _bound_markers(sql, params, dialect)
    if not bound:
        return sql, None
    escape = (lambda text: text.replace('%', '%%')) if style in ('format', 'pyformat') else (lambda text: text)
    pieces, position, keyed, positional = [], 0, {}, []
    for match, values in bound:
        pieces.append(escape(sql[position:match.start()]))
        name = match.group('name')
        markers = [f'{i}_{name}' for i in range(len(values))] if isinstance(params[name], tuple) else [name]
        pieces.append(', '.join(_MARKERS[style](marker) for marker in markers))
        keyed.update(zip(markers, values, strict=True))
        positional.extend(values)
        position = match.end()
    pieces.append(escape(sql[position:]))
    return ''.join(pieces), keyed if style == 'pyformat' else positional


def inline_parameters(sql, params, dialect, literals, encoding):
    """``sql`` as bytes in ``encoding``, each ``:name`` marker replaced by ``literals(values)`` - the driver's own
    SQL literal for each value, as bytes - for a driver that would put them into the text itself anyway.

    mysql-connector does: it finds its ``%s`` markers in the statement with a regex, which can't tell one from the
    ``%s`` in ``DATE_FORMAT(d, '%H:%i:%s')`` (9.3 alone lets ``%%s`` escape one, then turns every ``%%s`` in the
    statement, values included, into ``%s``). Given the statement whole, with no parameters, it sends it as it is -
    but for 9.3's last step, which runners._mysql_statement() undoes. A statement with no markers is ``sql`` itself.
    """
    bound = _bound_markers(sql, params, dialect)
    if not bound:
        return sql
    pieces, position = [], 0
    for match, values in bound:
        pieces.append(sql[position:match.start()].encode(encoding))
        pieces.append(b', '.join(literals(values)))
        position = match.end()
    pieces.append(sql[position:].encode(encoding))
    return b''.join(pieces)
