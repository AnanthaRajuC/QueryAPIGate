"""Cursor (keyset) pagination for a saved query (2026-12-01): `keyset` names the columns its rows are ordered by -
unique together, never null - and each page answers with a cursor for the next. Page 1,000 costs what page 1 does, and
a row added or removed between two calls doesn't shift the next page, as offset paging (`?page=`) does.

- **Declared** on a version: `keyset: ["created_at desc", "id"]` - one to four result columns, each written as it
  would be in an ORDER BY (a plain name, or a "quoted" one), with `asc` (the default) or `desc`.
- **Run**: the query's statement, as a subquery, filtered to the rows after the cursor and ordered by the keyset -
  `SELECT * FROM (<sql>) qag_keyset WHERE (k1 > :a0) OR (k1 = :a0 AND k2 > :a1) ORDER BY k1, k2` - then paged as any
  statement is. The cursor's values are bound as parameters, never written into the SQL. Every page of a keyset
  query is in its keyset's order, `?page=` ones included.
- **Answered**: while more rows follow, `X-Next-Cursor: <cursor>` and `Link: <...?cursor=...>; rel="next"`. The
  next page is `?cursor=<cursor>`, with the same parameters; with `page` too it's a 400.
- **A cursor** is the last row's keyset values, encoded (base64url JSON), with a check of the query and its keyset:
  one from another query, or from before the keyset changed, is `400 invalid_cursor`. It isn't signed and needs no
  secret: all it can do is say where in the caller's own result to start.

No cursor is given when a keyset column is masked for the caller - the cursor would carry its real value - or the last
row's key is null; `?page=` still pages such a query. The data plane serves a keyset query whose columns are ints or
text, for a caller without masking (dataplane._keyset_plan()); any other is served by Python.
"""
import base64
import binascii
import datetime as dt
import decimal
import hashlib
import json
import re
import uuid

from .errors import ApiError

MAX_COLUMNS = 4
PARAMETER = 'cursor'  # the query-string argument - a keyset query may not have a parameter by that name
_PREFIX = 'qag_after_'  # the cursor's values, bound by wrap(): a keyset query's own parameters may not start with it


def own_parameter(names):
    """The first of `names` that wrap()'s bound values would replace - a cursor's value standing in for the caller's,
    past its rules (review of 2026-12-11) - or None."""
    return next((n for n in sorted(names) if n.startswith(_PREFIX)), None)
_COLUMN_RE = re.compile(r'^\s*(?:([A-Za-z_][A-Za-z0-9_]{0,127})|"((?:[^"]|""){1,128})")(?:\s+(asc|desc))?\s*$', re.I)


def parse(value):
    """A declared keyset as [(name, quoted, descending)] - a 400 for one that isn't."""
    if not isinstance(value, list) or not 1 <= len(value) <= MAX_COLUMNS:
        raise ApiError(f'keyset is a list of 1 to {MAX_COLUMNS} result columns, e.g. ["created_at desc", "id"]',
                       code='invalid_body')
    keys, seen = [], set()
    for item in value:
        match = _COLUMN_RE.match(item) if isinstance(item, str) else None
        if match is None:
            raise ApiError(f'keyset: {item!r} is not a column, written as in an ORDER BY - a name or a "quoted" one, '
                           'then asc or desc', code='invalid_body')
        plain, quoted, direction = match.groups()
        name = plain if plain is not None else quoted.replace('""', '"')
        folded = name.lower() if plain is not None else name
        if folded in seen:
            raise ApiError(f"keyset names '{name}' twice", code='invalid_body')
        seen.add(folded)
        keys.append((name, plain is None, (direction or '').lower() == 'desc'))
    return keys


def normalize(value):
    """The keyset as it's stored: each column as it was declared, with an explicit direction only for desc."""
    return [(f'"{name.replace(chr(34), chr(34) * 2)}"' if quoted else name) + (' desc' if desc else '')
            for name, quoted, desc in parse(value)]


def check_columns(keys, columns):
    """Refuse a keyset naming a column the query's described result doesn't have (`columns`: their names)."""
    for name, quoted, _ in keys:
        if not any(column == name if quoted else column.lower() == name.lower() for column in columns):
            raise ApiError(f"keyset column '{name}' is not one of the query's result columns: {', '.join(columns)}",
                           code='invalid_body')


def _identifier(name, quoted, dialect):
    if not quoted:
        return name
    if dialect == 'mysql':
        return '`' + name.replace('`', '``') + '`'
    return '"' + name.replace('"', '""') + '"'


def wrap(sql, keys, after, dialect):
    """(sql, parameters): ``sql`` filtered to the rows after ``after`` (the last row's keyset values, or None for the
    first page) and ordered by ``keys``."""
    columns = [(_identifier(name, quoted, dialect), desc) for name, quoted, desc in keys]
    where, parameters = '', {}
    if after is not None:
        terms = []
        for i, (column, desc) in enumerate(columns):
            equal = [f'{columns[j][0]} = :{_PREFIX}{j}' for j in range(i)]
            terms.append('(' + ' AND '.join([*equal, f"{column} {'<' if desc else '>'} :{_PREFIX}{i}"]) + ')')
        where = '\nWHERE ' + ' OR '.join(terms)
        parameters = {f'{_PREFIX}{i}': value for i, value in enumerate(after)}
    order = ', '.join(column + (' DESC' if desc else '') for column, desc in columns)
    # newlines around the statement: a trailing -- comment in it ends at its own line, not ours
    return f'SELECT * FROM (\n{sql}\n) qag_keyset{where}\nORDER BY {order}', parameters


def fingerprint(query, keys):
    """A short check of the query and its keyset: what a cursor is held to."""
    text = json.dumps([query, [[name, quoted, desc] for name, quoted, desc in keys]])
    return hashlib.sha256(text.encode()).hexdigest()[:12]


def _plain(value):
    """A keyset value as JSON - tagged where JSON has no type for it, so it's bound back as what it was."""
    if value is None or isinstance(value, (bool, int, float, str)):
        return value
    if isinstance(value, decimal.Decimal):
        return {'$n': str(value)}
    if isinstance(value, dt.datetime):
        return {'$dt': value.isoformat()}
    if isinstance(value, dt.date):
        return {'$d': value.isoformat()}
    if isinstance(value, dt.time):
        return {'$t': value.isoformat()}
    if isinstance(value, uuid.UUID):
        return {'$u': str(value)}
    if isinstance(value, (bytes, bytearray, memoryview)):
        return {'$b': base64.b64encode(bytes(value)).decode()}
    return str(value)


_TAGS = {'$n': decimal.Decimal, '$dt': dt.datetime.fromisoformat, '$d': dt.date.fromisoformat,
         '$t': dt.time.fromisoformat, '$u': str, '$b': base64.b64decode}  # a uuid bound as text: every driver takes it


def _restored(value):
    if isinstance(value, dict) and len(value) == 1:
        (tag, text), = value.items()
        if tag in _TAGS and isinstance(text, str):
            return _TAGS[tag](text)
    if isinstance(value, (dict, list)):
        raise ValueError('not a keyset value')
    return value


def encode(fingerprint, values):
    raw = json.dumps({'k': fingerprint, 'v': [_plain(v) for v in values]}, separators=(',', ':'))
    return base64.urlsafe_b64encode(raw.encode()).decode().rstrip('=')


def decode(token, fingerprint, size):
    """The values a cursor carries - a 400 for one that isn't this query's keyset's."""
    invalid = ApiError("cursor isn't a cursor this query gave - start again without one", code='invalid_cursor')
    if not isinstance(token, str) or not token or len(token) > 8192:
        raise invalid
    try:
        data = json.loads(base64.urlsafe_b64decode(token + '=' * (-len(token) % 4)))
        if not isinstance(data, dict) or data.get('k') != fingerprint or not isinstance(data.get('v'), list) \
                or len(data['v']) != size:
            raise invalid
        values = [_restored(v) for v in data['v']]
    except (ValueError, TypeError, binascii.Error, decimal.InvalidOperation):
        raise invalid from None
    if any(v is None for v in values):
        raise invalid
    return values


def _index(name, quoted, columns):
    for i, column in enumerate(columns):
        if column == name if quoted else column.lower() == name.lower():
            return i
    return None


def masked(keys, columns, masked_columns):
    """Whether a keyset column is one of ``masked_columns`` (or missing) in this caller's result."""
    for name, quoted, _ in keys:
        i = _index(name, quoted, columns)
        if i is None or columns[i] in masked_columns:
            return True
    return False


def next_cursor(keys, fingerprint, columns, rows, masked):
    """The cursor after the last of ``rows`` - None when there's none to give: no rows, a keyset column masked for this
    caller (``masked``: the masked columns' names) or missing, or a null in the last row's key."""
    if not rows:
        return None
    indexes = [_index(name, quoted, columns) for name, quoted, _ in keys]
    if any(i is None or columns[i] in masked for i in indexes):
        return None
    last = rows[-1]
    values = [last[i] for i in indexes]
    if any(v is None for v in values):
        return None
    return encode(fingerprint, values)
