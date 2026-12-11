"""queryapigate.dataplane - the plans a Rust data plane in front of this server applies (ADR 0028, ADR 0030).

The data plane serves `/q/<name>` calls itself when it holds a plan for them, and forwards every other request here
unchanged. A forwarded call carrying the data plane's secret (QUERYAPIGATE_DATAPLANE_SECRET, X-QAG-Dataplane) is served
exactly as any other, with two differences:

- every store read the metadata cache would serve is made fresh, and its digest recorded (metacache.capture()); and
- if the call is one the data plane could serve (eligible()), its successful response carries the plan (X-QAG-Plan):
  everything this server decided about it that doesn't depend on the parameters' values.

A plan holds the verdicts only Python computes - the SQL guard, the table allow-list, the masking trace - as their
result: the statement to send, in segments around its bound parameters; its own row window, resolved per call; the
search_path a table-restricted PostgreSQL call pins; and per result column, its mask action. It names the digests of
the rows it was computed from (the key, the saved query, the connection), so the data plane uses it only for a call
whose rows digest the same, and a masked plan expires with the schema its trace was made from. The data plane never
decides anything of its own: it applies a plan, or it forwards.

A data plane from another release gets no plan, and no run store lease (app.py): the protocol between the two is
internal, so they must come from one release (X-QAG-Dataplane-Version, ADR 0030 section 1). It then forwards every call,
which is slower but answers as Python does.

Saved queries with `{name}` text placeholders never get a plan: their values are part of the SQL text, so the verdict
can change from one call to the next.

With Redis (QUERYAPIGATE_REDIS_URL), a key's rate limit and the server-wide QUERYAPIGATE_RATE_LIMIT are counted by the
data plane too, in the same buckets (ADR 0032), and so are a saved query's own rate_limit and max_concurrent, in its
bucket and slots (limits.py): the plan carries the limits, and the data plane counts a call only once it is going to
serve it. A call it forwards after counting says so (X-QAG-Rate-Counted), and is not counted again here. Its refusals
reach /metrics and the alerts with its runs report.
"""
import base64
import hmac
import ipaddress
import json
import logging
import os

from . import __version__, config, runners, sqltools

log = logging.getLogger('queryapigate')

SECRET_HEADER = 'X-QAG-Dataplane'
PEER_HEADER = 'X-QAG-Peer'
WANTED_HEADER = 'X-QAG-Plan-Wanted'
VERSION_HEADER = 'X-QAG-Dataplane-Version'  # the data plane's release, sent with its secret
PLAN_HEADER = 'X-QAG-Plan'
# On the data plane's own calls to /internal/dataplane/* - never on one it relays, which it takes off what a client
# sends. The secret says a call came through the data plane; this, beside it, that the data plane itself made it.
OWN_HEADER = 'X-QAG-Own'
COUNTED_HEADER = 'X-QAG-Rate-Counted'  # the rate-limit buckets a call the data plane forwards was counted in already
VERSION = 1
DIALECTS = ('postgres', 'mysql')  # the two the prototype serves - every other connection is forwarded
_ROWS = ('api_key', 'saved_query', 'connection')  # what a plan names the digests of, one row set each


SECRET_ENVIRON = 'HTTP_X_QAG_DATAPLANE'  # the two headers as WSGI names them - read, and removed, by app._CapturePeer
PEER_ENVIRON = 'HTTP_X_QAG_PEER'
# The data plane asks for a plan only when it would keep one: other calls it forwards keep the metadata cache
WANTED_ENVIRON = 'HTTP_X_QAG_PLAN_WANTED'
VERSION_ENVIRON = 'HTTP_X_QAG_DATAPLANE_VERSION'
COUNTED_ENVIRON = 'HTTP_X_QAG_RATE_COUNTED'
OWN_ENVIRON = 'HTTP_X_QAG_OWN'
UNPAIRED = ('This data plane is from another release than this server: it gets no plans and no run store lease '
            'until both are the same release')
_unpaired_seen: set = set()


def matches(supplied):
    """Whether a request's X-QAG-Dataplane is QUERYAPIGATE_DATAPLANE_SECRET, compared in constant time. The data plane
    drops the header from whatever a client sends, so only it can send the right one."""
    secret = config.dataplane_secret()
    return bool(secret and supplied) and hmac.compare_digest(supplied.encode('utf-8', 'replace'), secret.encode())


def paired(version):
    """Whether a data plane that sent `version` is from this server's release - logged once per other version."""
    if version == __version__:
        return True
    if version not in _unpaired_seen:
        _unpaired_seen.add(version)
        log.warning('%s (data plane %s, this server %s).', UNPAIRED, version or 'unknown', __version__)
    return False


def is_address(peer):
    """Whether X-QAG-Peer names an IP address - the client's socket address, as the data plane saw it."""
    try:
        ipaddress.ip_address(peer or '')
    except ValueError:
        return False
    return True


def eligible_caller(permission):
    """A caller the data plane may serve: a scoped API key - not an administrator, a signed-in user or an open server -
    in the default workspace, without the limits that keep state: no quota or max_concurrent, and a rate limit only
    when Redis holds its bucket, where the data plane counts it too (ADR 0032). Without Redis each process would count
    its own budget. A query_timeout and max_rows keep none: the plan carries them, and the data plane applies each as
    limits.py does."""
    return (permission is not None and not permission.admin and permission.claims is None and permission.role is None
            and not permission.claim_binding and permission.workspace == 'default'
            and (permission.rate_limit is None or config.redis_url() is not None)
            and permission.quota is None and permission.max_concurrent is None)


def counted(value):
    """X-QAG-Rate-Counted (`client=<limit>,<remaining>; key=<limit>,<remaining>; query=<limit>,<remaining>`, any of
    them) as {'client' | 'key' | 'query': (limit, remaining)}: the buckets the data plane counted this call in before
    forwarding it, and what they said - `query` the saved query's own rate limit (limits._check_query_rate()). {} for
    a value of any other shape."""
    found = {}
    for part in (value or '').split(';'):
        bucket, _, numbers = part.strip().partition('=')
        limit, _, remaining = numbers.partition(',')
        if bucket not in ('client', 'key', 'query') or bucket in found or not (limit.isascii() and limit.isdigit()
                                                                      and remaining.isascii() and remaining.isdigit()):
            return {}
        found[bucket] = (int(limit), int(remaining))
    return found


def digests(record):
    """{kind: digest} of the one row set of each kind this request read, or None when it read any kind twice with
    different results, or under more than one key - then no single set of rows explains the verdict."""
    found = {}
    for (kind, _key), seen in record.items():
        if kind in found or len(seen) != 1:
            return None
        found[kind] = next(iter(seen))
    return found if all(kind in found for kind in _ROWS) else None


def _operand(operand):
    """A window operand as a plan carries it: {'value': n} for a literal, {'param': name, 'clause': ...} for a bound
    one - resolved and checked per call, as sqltools._window_value() does - or None for none."""
    if operand is None:
        return None
    token, clause = operand
    if token.startswith(':'):
        return {'param': token[1:], 'clause': clause}
    return {'value': int(token)}


def statement(sql, dialect):
    """The plan's statement: `sql` (as validated) in segments - text, and {'param': name} where a bound parameter goes -
    with its own row window apart when the runner pages it (runners._prepare()), and where MySQL's time-limit hint goes
    (runners._mysql_timeout_wrap()). None when the data plane couldn't send it as the runner does."""
    paginated = sqltools.is_paginated(sql, dialect)
    limit = offset = None
    if paginated:
        sql, limit, offset = sqltools.own_window(sql, dialect)
    hint_at = runners._leading_select(sql) if dialect == 'mysql' else None
    if dialect == 'mysql' and hint_at is None:
        return None  # the runner sets the session's time limit for this one, a round trip the data plane doesn't make
    segments, position = [], 0
    for match in sqltools._param_re(dialect).finditer(sql):
        if match.group('name'):
            segments.append(sql[position:match.start()])
            segments.append({'param': match.group('name')})
            position = match.end()
    segments.append(sql[position:])
    if hint_at is not None and hint_at > len(segments[0]):
        return None
    if hint_at is not None:  # a UTF-8 byte offset, as the data plane slices: a character before it can be wider
        hint_at = len(segments[0][:hint_at].encode('utf-8'))
    return {'segments': segments, 'paginated': paginated, 'limit': _operand(limit), 'offset': _operand(offset),
            'hint_at': hint_at}


# Why a `/q/` call a data plane asked a plan for got none: logged once per query version and reason, and counted in
# /metrics (queryapigate_dataplane_kept_total), so a query left with Python is never left there unsaid.
KEPT_REASONS = {
    'caller': 'its caller is one the data plane leaves to Python (an administrator, a signed-in user, another '
              'workspace, a key with a quota or max_concurrent, or a rate limit without Redis)',
    'rows': 'its key, query or connection changed while it ran',
    'dialect': 'its connection is not PostgreSQL or MySQL',
    'tls_defaults': "libpq would read TLS settings for its connection from this server's environment (PGSSL*) or "
                    '~/.postgresql/, which the data plane does not read',
    'connection_override': 'it was run on another connection than its own',
    'cache_ttl': 'it has a cache_ttl, and no Redis holds the response cache',
    'query_limits': 'it has its own max_concurrent or rate_limit, and no Redis holds their counts',
    'deprecated': 'it is deprecated',
    'record_parameters': 'it records its parameter values in history (record_parameters)',
    'keyset': "its keyset columns aren't ints or text, or the caller has masking",
    'text_placeholder': 'its SQL has {name} text placeholders',
    'writes': "it isn't read-only, or writes are on for its caller",
    'embed': 'a parameter is embedded (embed)',
    'statement': "its statement can't be sent as the runner sends it (MySQL without a leading SELECT)",
    'masking': "its masking schema isn't cached",
}
_kept_seen: set = set()

# What libpq reads TLS settings from besides a connection's own (runners.POSTGRES_TLS): the environment, and the files
# in ~/.postgresql/ it takes for a setting left out. The data plane may run where they differ - another container -
# and reads only the connection's own, so a connection they would change stays with Python (dataplane/src/tls.rs
# declines the same, where it runs).
LIBPQ_TLS_ENV = ('PGSSLMODE', 'PGREQUIRESSL', 'PGSSLROOTCERT', 'PGSSLCERT', 'PGSSLKEY', 'PGSSLCRL', 'PGSSLCRLDIR',
                 'PGSSLCERTMODE', 'PGSSLNEGOTIATION', 'PGSSLSNI', 'PGSSLMINPROTOCOLVERSION', 'PGSERVICE',
                 'PGSERVICEFILE', 'PGCHANNELBINDING')
_LIBPQ_TLS_FILES = (('sslrootcert', 'root.crt'), ('sslcrl', 'root.crl'), ('sslcert', 'postgresql.crt'),
                    ('sslkey', 'postgresql.key'))


def libpq_tls_defaults(details):
    """Whether libpq would take any of a PostgreSQL connection's TLS settings from outside its details."""
    if details.get('sslmode') == 'disable':
        return False
    if any(os.environ.get(name) is not None for name in LIBPQ_TLS_ENV):
        return True
    home = os.path.join(os.path.expanduser('~'), '.postgresql')
    return any(details.get(key) in (None, '') and os.path.exists(os.path.join(home, name))
               for key, name in _LIBPQ_TLS_FILES)


def _kept(query_name, number, reason):
    """No plan for this call, because of `reason` (a KEPT_REASONS key): counted, and said once per query version."""
    from . import metrics
    metrics.inc_dataplane_kept(query_name, reason)
    if reason != 'rows' and (query_name, number, reason) not in _kept_seen and len(_kept_seen) < 10_000:
        _kept_seen.add((query_name, number, reason))
        log.info("Saved query '%s' (version %s) is served by Python, not the data plane: %s.", query_name, number,
                 KEPT_REASONS[reason])
    return None


def build(record, permission, query_name, number, saved, connection_name, result, effective_allow_writes,
          cached=None):
    """The plan for a `/q/` call that just succeeded, or None when the data plane must keep forwarding it - and why,
    through _kept(). `cached`: a query with a cache_ttl, what its entries are keyed and described by (app.py) - served
    only from Redis, where the data plane reads and writes the same entries (ADR 0036)."""
    prepared = getattr(result, 'prepared', None)
    if prepared is None:
        return None
    rows = digests(record)
    if not eligible_caller(permission):
        return _kept(query_name, number, 'caller')
    if rows is None:
        return _kept(query_name, number, 'rows')
    if effective_allow_writes:
        return _kept(query_name, number, 'writes')
    details = prepared['details']
    dialect = details['db']
    if dialect not in DIALECTS:
        return _kept(query_name, number, 'dialect')
    if dialect == 'postgres' and libpq_tls_defaults(details):
        return _kept(query_name, number, 'tls_defaults')
    if connection_name != saved.get('connection_name'):
        return _kept(query_name, number, 'connection_override')
    if saved.get('cache_ttl') and (cached is None or config.redis_url() is None):  # in this process's memory
        return _kept(query_name, number, 'cache_ttl')
    from . import limits
    own = limits.for_query(query_name, saved)
    if own is not None and config.redis_url() is None:  # each process would count its own: Python counts them all
        return _kept(query_name, number, 'query_limits')
    if saved.get('deprecated'):  # its Deprecation and Sunset headers, and its 410, are Python's (lifecycle.py)
        return _kept(query_name, number, 'deprecated')
    if saved.get('record_parameters'):  # its runs' parameter values go in history: Python writes those entries
        return _kept(query_name, number, 'record_parameters')
    keyset_plan = None
    if saved.get('keyset'):  # cursor pagination (keyset.py): served when its cursor values are ints or text
        keyset_plan = _keyset_plan(query_name, number, saved, prepared, dialect)
        if keyset_plan is None:
            return _kept(query_name, number, 'keyset')
    if sqltools._BRACE_RE.search(saved['sql_query']):
        return _kept(query_name, number, 'text_placeholder')
    if not sqltools.is_read_only(prepared['sql'], dialect):
        return _kept(query_name, number, 'writes')
    if any(isinstance(rule, dict) and rule.get('embed') for rule in (saved.get('query_parameters') or {}).values()):
        return _kept(query_name, number, 'embed')
    if keyset_plan is not None:
        from . import keyset
        sent = statement(keyset.wrap(prepared['sql'], keyset.parse(saved['keyset']), None, dialect)[0], dialect)
    else:
        sent = statement(prepared['sql'], dialect)
    if sent is None:
        return _kept(query_name, number, 'statement')
    mask, expires_in = None, None
    masked = prepared['mask_plan']
    if masked is not None:
        from . import masking
        expires_in = masking.schema_expires_in(connection_name)
        if expires_in is None:
            return _kept(query_name, number, 'masking')
        mask = {'columns': len(masked.traced), 'actions': masked.actions, 'fired': masked.fired}
    return {'v': VERSION, 'rows': rows, 'key': {'workspace': permission.workspace, 'name': permission.name},
            # (count, period in seconds): counted by the data plane in Redis, in the bucket Python counts it in
            'rate_limit': list(permission.rate_limit) if permission.rate_limit else None,
            'rate_limit_burst': permission.rate_limit_burst,  # the bucket's size, when the key gives one
            # the key's own limits (ADR 0011), applied as limits.timeout() and limits.rows() apply them; an int
            # query_timeout stays one, as min() keeps it
            'query_timeout': permission.query_timeout, 'max_rows': permission.max_rows,
            'query': {'name': query_name, 'version': number}, 'connection': {'name': connection_name,
            'dialect': dialect}, 'statement': sent, 'search_path': prepared['search_path'], 'mask': mask,
            'expires_in': expires_in,
            # the declared parameters params.resolve() enforces: those the SQL uses, found as app.run_saved() finds them
            'used': sorted(sqltools.placeholder_names(saved['sql_query'])),
            'sql': prepared['sql'],  # as validated: what engine.execute_sql() logs and hashes
            # the query's own limits (limits.QueryLimits), counted by the data plane in Redis, in Python's buckets and
            # slots: its rate limit, then a slot in its max_concurrent (limits.acquire())
            'query_limits': None if own is None else {
                'budget': own.budget, 'max_concurrent': own.max_concurrent,
                'rate_limit': list(own.rate_limit) if own.rate_limit else None,
                'rate_limit_burst': own.rate_limit_burst, 'shown': config.format_rate_limit(own.rate_limit)},
            **({'keyset': keyset_plan} if keyset_plan is not None else {}),
            # its cache_ttl (ADR 0036): answered from Python's entries in Redis, and a miss stored there for both
            **({'cache': cached} if cached is not None else {})}


# A cursor's values the data plane binds and writes as Python does: ints and text - the kinds whose values arrive as
# an int or a str (resultcolumns.py). A timestamp or a decimal one keeps its query with Python.
KEYSET_KINDS = ('integer', 'string', 'uuid')


def _keyset_plan(query_name, number, saved, prepared, dialect):
    """A keyset query's part of the plan: the statement after a cursor (its values as `qag_after_<i>` parameters),
    the check a cursor is held to, and its columns - or None, to keep the query with Python: a caller with masking
    (a cursor on a masked column is refused, and which is masked is Python's to say), or a column whose values
    aren't ints or text, or one the query's described result doesn't have."""
    from . import keyset, resultcolumns
    if prepared['mask_plan'] is not None:
        return None
    if keyset.own_parameter({*(saved.get('query_parameters') or {}), *sqltools.placeholder_names(prepared['sql'])}):
        return None  # a parameter the cursor's values would replace: Python refuses to page it (engine.py)
    keys = keyset.parse(saved['keyset'])
    record = resultcolumns.load(query_name, number)
    described = (record or {}).get('columns') or []
    columns = []
    for name, quoted, _desc in keys:
        found = [c for c in described if (c['name'] == name if quoted else c['name'].lower() == name.lower())]
        if not found or found[0]['kind'] not in KEYSET_KINDS:
            return None
        columns.append({'name': name, 'quoted': quoted})
    after = statement(keyset.wrap(prepared['sql'], keys, [None] * len(keys), dialect)[0], dialect)
    if after is None:
        return None
    return {'check': keyset.fingerprint(query_name, keys), 'columns': columns, 'after': after}


def encode(plan):
    """The plan as the X-QAG-Plan header's value: compact JSON, base64url - header-safe whatever the SQL holds."""
    text = json.dumps(plan, separators=(',', ':'), sort_keys=True)
    return base64.urlsafe_b64encode(text.encode('utf-8')).decode('ascii')


def decode(value):
    return json.loads(base64.urlsafe_b64decode(value.encode('ascii')))
