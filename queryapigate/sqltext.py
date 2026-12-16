"""How each database reads the text of a statement: where its strings, quoted names and comments begin and end.

Every check on caller-written SQL - one statement, no hidden write, only the allowed tables - looks at what is left
once those are set aside, so it is worth exactly as much as this module's agreement with the database. Where the two
disagree, text we take for a string is SQL to the database, and a second statement can hide in it. One set of rules
used to serve all of them (backslash escapes aside), and that let a read-only key change data (fixed in 0.61.0).

So each database has its own rules here, taken from its lexer, and a statement those rules can't account for in full
is refused (``refuse_unreadable()``) rather than checked on a guess. ``tests/test_sql_reading.py`` holds the rules to
what the databases do: run against real servers in CI, it sends the disagreements found so far and generated ones.

This is the first lock. Each driver that can be told to run one statement only is told so as well (runners.py): MySQL
by a connection flag, DuckDB by its own parser, PostgreSQL by asking it to open the text as one cursor.

What differs, and where:

==================  ==================================================================================================
``--``              starts a comment anywhere, but on MySQL only before a space, a control character or the end:
                    ``1 --1`` is 1 minus -1 there. PostgreSQL's and Trino's ends at a carriage return too.
``#``               a comment on MySQL; on ClickHouse only as ``# `` and ``#!``
``//``              a comment on H2 and Snowflake
``/* /* */ */``     nests on PostgreSQL, SQL Server, H2 and DuckDB; on ClickHouse from some version on
``/*! */``          runs, on MySQL and MariaDB; ``/*M! */`` on MariaDB
``\\'``              an escaped quote on MySQL, ClickHouse and Snowflake, and in PostgreSQL's and DuckDB's ``E'...'``
``$$ $$``           a string on PostgreSQL, DuckDB, H2, Snowflake and ClickHouse, with a tag between the dollars on some
``[ ]``             a quoted name on SQLite and SQL Server
```` ` ` ````         a quoted name on MySQL, ClickHouse, SQLite and H2, and on DuckDB from 2.0
``q'[ ]'``          a string on Oracle
==================  ==================================================================================================
"""
import functools
import re

from .errors import ApiError

# Each runs to the end of the text when it is never closed. Such a statement is refused (unreadable()), and taking the
# rest in one step keeps the reading linear: giving up there, and trying again from the next character, is quadratic.
_STRING = r"'[^']*+(?:''[^']*+)*+(?:'|\Z)"
_NAME = r'"[^"]*+(?:""[^"]*+)*+(?:"|\Z)'
_BACKTICK = r'`[^`]*+(?:``[^`]*+)*+(?:`|\Z)'
_ESCAPED_STRING = r"'(?:[^'\\]++|\\.|'')*+(?:'|\\?\Z)"
_ESCAPED_NAME = r'"(?:[^"\\]++|\\.|"")*+(?:"|\\?\Z)'
_ESCAPED_BACKTICK = r'`(?:[^`\\]++|\\.|``)*+(?:`|\\?\Z)'

_LINE = r'--[^\n]*+'
_LINE_CR = r'--[^\n\r]*+'  # ends at either
_BLOCK = r'/\*.*?(?:\*/|\Z)'


def _nested(depth):
    """A block comment with others inside it, to ``depth`` levels; deeper, and _nests_well() refuses it."""
    comment = _BLOCK
    for _ in range(depth):
        comment = rf'/\*(?:[^*/]++|\*(?!/)|/(?!\*)|{comment})*+(?:\*/|\Z)'
    return comment


_NESTING = 3
_NESTED_BLOCK = _nested(_NESTING)
# PostgreSQL: a letter there is any byte above 0x7f too, and a name can contain $ - so neither E nor $ opens a string
# in the middle of one. A string continued on another line is read as it began, so an E'...' goes on as one.
_PG_LETTER = r'A-Za-z_\x80-\U0010ffff'
_PG_E_STRING = (rf"(?<![{_PG_LETTER}0-9$])[eE]{_ESCAPED_STRING}"
                rf"(?:(?:\s|--[^\n\r]*+(?:[\n\r]|\Z))*+{_ESCAPED_STRING})*+")
_PG_DOLLAR = (rf'(?<![{_PG_LETTER}0-9$])\$(?P<tag>(?:[{_PG_LETTER}][{_PG_LETTER}0-9]*+)?)\$'
              r'(?:.*?\$(?P=tag)\$|.*+)')
_DOLLAR = r'(?<![\w$])\$\$.*?(?:\$\$|\Z)'
_HEREDOC = r'\$(?P<tag>[A-Za-z0-9_]*+)\$(?:.*?\$(?P=tag)\$|.*+)'
_BRACKET = r'\[[^\]]*+(?:\]|\Z)'
_BRACKET_DOUBLED = r'\[[^\]]*+(?:\]\][^\]]*+)*+(?:\]|\Z)'
_ORACLE_Q = (r"(?<![\w$#])[nN]?[qQ]'(?:\[.*?(?:\]'|\Z)|\{.*?(?:\}'|\Z)|\(.*?(?:\)'|\Z)|<.*?(?:>'|\Z)"
             r"|(?P<delimiter>[^\s\[{(<])(?:.*?(?P=delimiter)'|.*+))")
_MYSQL_LINE = r'--(?=[\x00-\x20\x7f]|\Z)[^\n]*+|\#[^\n]*+'

# In each, what starts first wins; where two could start at the same place, the order here decides.
PATTERNS = {
    'mysql': '|'.join((_ESCAPED_STRING, _ESCAPED_NAME, _BACKTICK, _MYSQL_LINE, _BLOCK)),
    'clickhouse': '|'.join((_ESCAPED_STRING, _ESCAPED_NAME, _ESCAPED_BACKTICK, _LINE, r'\#[ !][^\n]*+', _BLOCK,
                            _HEREDOC)),
    'postgres': '|'.join((_PG_E_STRING, _STRING, _NAME, _LINE_CR, _NESTED_BLOCK, _PG_DOLLAR)),
    'duckdb': '|'.join((_PG_E_STRING, _STRING, _NAME, _BACKTICK, _LINE_CR, _BLOCK, _PG_DOLLAR)),
    'sqlite': '|'.join((_STRING, _NAME, _BACKTICK, _BRACKET, _LINE, _BLOCK)),
    'trino': '|'.join((_STRING, _NAME, _LINE_CR, _BLOCK)),
    'h2': '|'.join((_STRING, _NAME, _BACKTICK, _LINE, r'//[^\n]*+', _BLOCK, _DOLLAR)),
    # Through JDBC
    'sqlserver': '|'.join((_STRING, _NAME, _BRACKET_DOUBLED, _LINE, _NESTED_BLOCK)),
    'oracle': '|'.join((_ORACLE_Q, _STRING, _NAME, _LINE, _BLOCK)),
    'snowflake': '|'.join((_ESCAPED_STRING, _NAME, _LINE, r'//[^\n]*+', _BLOCK, _DOLLAR)),
    # A statement whose database isn't known here: bookkeeping (which parameters it names), never a check alone. A quote
    # that isn't closed may be one another database has escaped, so what follows it stays in view.
    None: '|'.join((r"'[^']*+(?:''[^']*+)*+'", r'"[^"]*+(?:""[^"]*+)*+"', r'`[^`]*+(?:``[^`]*+)*+`', _LINE, _BLOCK)),
}
_LITERALS = {name: re.compile(pattern, re.S) for name, pattern in PATTERNS.items()}

# Databases where one block comment inside another means different things by version, so it is refused
_NESTING_VARIES = {'duckdb', 'clickhouse', 'h2', 'snowflake'}
# SQL Server runs several statements in one message with nothing between them: `SELECT 1 DROP TABLE orders`
BATCHES = {'sqlserver'}

# What a JDBC URL says the database is. Any other is read every way there is (readings()).
_JDBC = {'sqlserver': 'sqlserver', 'jtds': 'sqlserver', 'sybase': 'sqlserver', 'oracle': 'oracle',
         'snowflake': 'snowflake', 'postgresql': 'postgres', 'redshift': 'postgres', 'mysql': 'mysql',
         'mariadb': 'mysql', 'h2': 'h2', 'sqlite': 'sqlite', 'duckdb': 'duckdb', 'trino': 'trino', 'presto': 'trino',
         'clickhouse': 'clickhouse', 'ch': 'clickhouse'}
_UNKNOWN_JDBC = ('sqlserver', 'oracle', 'postgres', 'mysql', 'snowflake', 'h2')


def readings(dialect, jdbc_url=None):
    """The rules to check a statement by: the database's own - or, for a JDBC connection whose URL doesn't say which
    database it is, several, all of which must find it safe."""
    if dialect != 'jdbc':
        return (dialect if dialect in _LITERALS else None,)
    product = re.match(r'jdbc:(\w+)', str(jdbc_url or ''), re.I)
    known = _JDBC.get(product.group(1).lower()) if product else None
    return (known,) if known else _UNKNOWN_JDBC


def literals_re(dialect):
    """Matches each string, quoted name and comment of a statement, as ``dialect`` reads it."""
    return _LITERALS[dialect if dialect in _LITERALS else None]


def pattern(dialect):
    return PATTERNS[dialect if dialect in PATTERNS else None]


def is_comment(text):
    return text.startswith(('--', '/*', '#', '//'))


@functools.lru_cache(maxsize=1024)
def masked(sql, dialect):
    """``sql`` with every string, quoted name and comment replaced by a space."""
    return literals_re(dialect).sub(' ', sql)


# Control characters other than tab, newline, vertical tab, form feed and carriage return. NUL ends a statement early
# on some databases; the rest are never legitimate outside a string.
_CONTROL_RE = re.compile(r'[\x01-\x08\x0e-\x1f]')
_LONE_CR_RE = re.compile(r'\r(?!\n|\Z)')
_HINT_QUOTE_RE = re.compile(r'/\*\+[^`\'"]*+[`\'"]')


# DuckDB takes these for a space, so an E'...' or a $$ after one opens a string there; PostgreSQL takes them for letters
_UNICODE_SPACE = '\x85\xa0\u1680\u180e\u2000-\u200f\u2028-\u202f\u205f-\u206f\u3000\ufeff'
_UNICODE_SPACE_RE = re.compile(f'[{_UNICODE_SPACE}]')
_DOLLAR_TAG_RE = re.compile(r'\$[^$]*+\$')
_ONE_E_STRING_RE = re.compile(rf'[eE]{_ESCAPED_STRING}', re.S)
_PLAIN_BACKTICK_RE = re.compile(r'`[\w .]++`')


def _duckdb_varies(text):
    """Why DuckDB's versions don't agree where this string or name ends, or None. 2.0 has a parser of its own."""
    if text[0] == '`' and not _PLAIN_BACKTICK_RE.fullmatch(text):
        return 'a name in backticks has more in it than letters, digits, spaces and dots - quote it with "'
    if text[0] in 'eE' and not _ONE_E_STRING_RE.fullmatch(text):
        return "an E'...' string goes on in a second pair of quotes"
    if text[0] == '$' and _UNICODE_SPACE_RE.search(_DOLLAR_TAG_RE.match(text).group(0)):
        return 'a $...$ quote has a Unicode space in it'
    return None


def _nests_well(comment):
    """Whether every comment inside this one is closed, none deeper than is read."""
    depth = 0
    for token in re.findall(r'/\*|\*/', comment):
        depth += 1 if token == '/*' else -1
        if depth > _NESTING + 1:
            return False
    return depth == 0


def unreadable(sql, dialect):
    """Why this statement can't be read with certainty, or None."""
    if '\x00' in sql:
        return 'it contains a NUL character'
    for match in literals_re(dialect).finditer(f'{sql}\n'):  # only what is never closed takes in the added newline
        text = match.group(0)
        if match.end() > len(sql):
            return 'a comment is never closed' if text.startswith('/*') else 'a quote is never closed'
        if text.startswith('/*'):
            if dialect == 'mysql':
                if text.startswith(('/*!', '/*M!')):
                    return f'{text[:text.index("!") + 1]} ... */ is not a comment: MySQL or MariaDB runs what is in it'
                if _HINT_QUOTE_RE.match(text):  # a quoted name in a hint may hold the */ that seems to end it
                    return 'an optimizer hint contains a quote'
            if dialect in _NESTING_VARIES and '/*' in text[2:]:
                return 'one comment is inside another'
            if dialect in ('postgres', 'sqlserver') and not _nests_well(text):
                return 'its comments are nested too deeply'
        elif is_comment(text) and _LONE_CR_RE.search(text):
            return 'a comment contains a carriage return that ends no line'
        elif dialect == 'duckdb' and (reason := _duckdb_varies(text)):
            return reason
    rest = masked(sql, dialect)
    if dialect == 'duckdb' and _UNICODE_SPACE_RE.search(rest):
        return 'it contains a non-breaking or other Unicode space outside quotes - use an ordinary one'
    if _CONTROL_RE.search(rest):
        return 'it contains a control character outside a string'
    if dialect in ('h2', 'snowflake') and re.search(r'[\x80-\U0010ffff]\$', sql):
        return 'a $ follows a character that may or may not be part of a name'  # H2 goes by Java's idea of a letter
    if dialect == 'clickhouse' and re.search('[\u2018\u2019\u201c\u201d]', rest):
        return 'it contains typographic quotes, which some versions read as strings'
    return None


def refuse_unreadable(sql, dialect):
    reason = unreadable(sql, dialect)
    if reason:
        raise ApiError(f"This statement can't be checked, so it isn't run: {reason}", code='sql_unreadable')


_UNICODE_ESCAPED_RE = re.compile(r'(?<![\w$])[uU]&\Z')


def plain(sql, dialect):
    """The same statement in SQL any parser reads alike, for one that has its own idea of ``dialect`` (sqlglot):
    without its comments, its E'...' and $$...$$ strings as ordinary ones holding a stand-in, and MySQL's ``--1`` as
    ``- -1``. For checking only, never for running. None when it can't be: a U&"..." name spells itself in escapes."""
    pieces, position = [], 0

    def between(text):
        if dialect == 'mysql':
            text = text.replace('--', '- -')
        return text.replace('\r\n', '\n').replace('\r', '\n').replace('\f', ' ').replace('\v', ' ')
    for match in literals_re(dialect).finditer(sql):
        before, text = sql[position:match.start()], match.group(0)
        if text[0] in '\'"' and _UNICODE_ESCAPED_RE.search(before):
            return None
        pieces.append(between(before))
        if is_comment(text):
            pieces.append('\n' if '\n' in text else ' ')
        elif text[0] in 'eE$':
            pieces.append("'x'")
        elif text[0] == '`' and dialect == 'duckdb':  # plain inside: _duckdb_varies()
            pieces.append(f'"{text[1:-1]}"')
        else:
            pieces.append(text)
        position = match.end()
    pieces.append(between(sql[position:]))
    return ''.join(pieces)
