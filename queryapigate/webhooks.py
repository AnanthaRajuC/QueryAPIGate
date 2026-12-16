"""Outbound webhooks (ADR 0035 §5-6, experimental): a workspace's subscription to its event log, delivered by POST,
signed the Standard Webhooks way - so a CRM, a ticketing system or a serverless function hears of a run, a finished
job, an agent's write waiting for approval or a live query's change without holding a connection open.

**A webhook** is a name, an `https://` URL, the event `types` it wants (TYPES), `filters` (the event stream's:
`query`, `connection`, `status`, `kind` - narrowing, never widening), `active`, and optionally `as_key`: the API key
whose view of the log it gets - its own runs and jobs, as that key's `/events` stream. Without one it gets every event
of its workspace. Each workspace's webhooks see only its own events.

**The request:** one event per POST, `{"id", "type", "occurred_at", "data"}` (`data` the event as the stream sends
it), with `webhook-id` (the event's id: constant across retries, so a receiver drops a repeat), `webhook-timestamp`
and `webhook-signature: v1,<base64 HMAC-SHA256 of id.timestamp.body>`. The secret - `whsec_` and 32 random bytes - is
made here, shown once, and stored encrypted like a connection password (rekey.py re-encrypts it). Rotating it signs
with the old and the new for `grace_minutes` (a day unless said), space-separated, so a receiver rolls over without
refusing one.

**Delivery** is audit streaming's (auditstream.py): each webhook has a cursor - the newest event id it is past - and a
lease in `webhook_deliveries`, so one instance delivers it at a time, in event order, at least once. A 2xx within
TIMEOUT seconds acknowledges; anything else is retried after BACKOFF (10 s, 1 min, 10 min, 1 h, then every 6 h). An
event still undelivered when it is about to age out of the log (QUERYAPIGATE_EVENTS_RETENTION_HOURS, less DROP_MARGIN)
is skipped and counted as **dropped** - on the webhook and in /metrics - never silently. A webhook that has acknowledged
nothing for FAILING_AFTER is `failing`, which raises the `webhook_failing` alert; it keeps retrying until fixed or
switched off. Its last error - a status, or the connection's reason, never the response's body - is on its resource.

On PostgreSQL an event's id is handed out before its transaction commits, so a smaller id can become visible after a
larger one: only events older than SETTLE seconds are delivered, so the cursor never passes one still to appear. The
run store says what's settled itself (runstore.settled_id()); SQLite commits in id order.

**Where it may point (SSRF, §6):** `https://` only - `http://` only to localhost, with QUERYAPIGATE_WEBHOOK_ALLOW_HTTP.
The host is resolved when each request is made, and every address it resolves to must be a global one: loopback,
private, link-local (the cloud metadata service), CGNAT, multicast and unspecified addresses are refused unless the
host is in QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS. The connection is made to the address checked, so the name can't be
rebound in between; TLS still checks the certificate against the name. No redirect is followed (a 3xx is a failure),
and at most 4 KiB of the response is read, then discarded. With HTTPS_PROXY set the request goes through the proxy
(CONNECT host:port), after the same check: the proxy is then the egress control.
"""
import base64
import hashlib
import hmac
import http.client
import ipaddress
import json
import logging
import os
import re
import secrets
import socket
import ssl
import threading
import time
import urllib.parse
from collections import deque
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timedelta

from . import __version__, config, db, scope, store
from .errors import ApiError

log = logging.getLogger('queryapigate')

TYPES = ('query.run', 'job.finished', 'write_request.created', 'live.changed')
TEST = 'webhook.test'
FILTERS = ('query', 'connection', 'status', 'kind')
FIELDS = ('url', 'types', 'filters', 'active', 'as_key', 'description')
TIMEOUT = 10.0
BACKOFF = (10, 60, 600, 3600, 6 * 3600)
FAILING_AFTER = 24 * 3600
DROP_MARGIN = 600          # seconds before an event ages out of the log that a webhook gives up on it
SETTLE = 5.0               # seconds a PostgreSQL event id waits before it is delivered (see above)
LEASE_SECONDS = 60.0
ROUND_SECONDS = 20.0       # one webhook's turn: with a slow receiver and a long backlog it doesn't keep the others out
INTERVAL = 2.0
PAGE = 200
MAX_RESPONSE = 4096
DEFAULT_GRACE_MINUTES = 24 * 60
MAX_GRACE_MINUTES = 7 * 24 * 60
WORKERS = 4
AUTO_START = True          # tests turn the thread off and call deliver_once()
_NAME_RE = re.compile(r'^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$')
_TIME = '%Y-%m-%d %H:%M:%S'
_LOOPBACK_NAMES = frozenset({'localhost', '127.0.0.1', '::1'})


def enabled():
    return config.webhooks()


def new_secret():
    """`whsec_` and 32 random bytes in base64, as Standard Webhooks libraries take it."""
    return 'whsec_' + base64.b64encode(secrets.token_bytes(32)).decode('ascii')


def sign(secret, msg_id, stamp, body):
    """`v1,<base64 HMAC-SHA256>` of `<msg_id>.<stamp>.<body>`, keyed by the secret's bytes - the scheme live.py's
    verify_signature() checks for Debezium."""
    key = base64.b64decode(secret.removeprefix('whsec_'))
    digest = hmac.new(key, f'{msg_id}.{stamp}.'.encode() + body, hashlib.sha256).digest()
    return 'v1,' + base64.b64encode(digest).decode('ascii')


# --------------------------------------------------------------------------------------
# Validation
# --------------------------------------------------------------------------------------

def _not_found(name):
    return ApiError(f"No webhook named '{name}'", 404, code='webhook_not_found')


def _check_name(name):
    if not isinstance(name, str) or not _NAME_RE.match(name):
        raise ApiError("A webhook's name is 1-100 letters, digits, '.', '_' or '-', starting with a letter or digit",
                       code='invalid_name')


def check_url(url):
    """``url``, if a webhook may point there by its shape - https (http only to localhost, allowed by setting), a host,
    no credentials - and, for an address given literally, one the SSRF rules allow. A name is checked when each
    request is made (target())."""
    if not isinstance(url, str) or not url or len(url) > 2000:
        raise ApiError('url is required: where the events are POSTed, https://...', code='invalid_url')
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or '').lower()
    if parts.scheme not in ('https', 'http') or not host:
        raise ApiError('A webhook URL is https://host/path', code='invalid_url')
    if parts.scheme == 'http' and not (config.webhook_allow_http() and host in _LOOPBACK_NAMES):
        raise ApiError('A webhook URL must be https:// - http:// is allowed only to localhost, with '
                       'QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1, for development', code='invalid_url')
    if parts.username or parts.password:
        raise ApiError('A webhook URL may not hold credentials - the receiver checks the signature instead',
                       code='invalid_url')
    if parts.fragment:
        raise ApiError('A webhook URL has no #fragment', code='invalid_url')
    try:
        parts.port  # noqa: B018 - raises for a port that isn't one
    except ValueError:
        raise ApiError('The URL has an invalid port', code='invalid_url') from None
    try:
        literal = ipaddress.ip_address(host)
    except ValueError:
        literal = None
    if literal is not None and not _allowed_address(literal, host):
        raise ApiError(f'{host} is not a public address, so a webhook may not point there unless it is listed in '
                       'QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS', code='webhook_target_refused')
    return url


def _allowed_host(host):
    """A host the SSRF rules let through whatever it resolves to: listed in QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS - or
    localhost, when http is allowed for development."""
    host = host.lower().rstrip('.')
    return host in config.webhook_allowed_hosts() or (config.webhook_allow_http() and host in _LOOPBACK_NAMES)


def _allowed_address(address, host):
    if _allowed_host(host):
        return True
    return all(found.is_global and not found.is_multicast and not getattr(found, 'is_site_local', False)
               for found in _reached(address))


_NAT64 = tuple(ipaddress.ip_network(network) for network in ('64:ff9b::/96', '64:ff9b:1::/48'))
_IPV4_COMPATIBLE = ipaddress.ip_network('::/96')


def _reached(address):
    """The addresses a connection to ``address`` can end at: itself - and the IPv4 address an IPv6 one carries, which a
    translator (NAT64, 6to4, Teredo) or the kernel (::ffff:a.b.c.d) takes it to. A public-looking IPv6 address must
    not be a way to a private IPv4 one."""
    if not isinstance(address, ipaddress.IPv6Address):
        return [address]
    if address.ipv4_mapped is not None:
        return [address.ipv4_mapped]
    last = ipaddress.IPv4Address(int(address) & 0xffffffff)
    if address in _NAT64[0]:
        return [last]  # the prefix itself isn't global: what counts is where it leads
    if address in _NAT64[1] or address in _IPV4_COMPATIBLE:
        return [address, last]
    if address.sixtofour is not None:
        return [address, address.sixtofour]
    if address.teredo is not None:
        return [address, *address.teredo]
    return [address]


def validate(fields, partial=False):
    """The webhook's stored fields, normalised; raises naming the problem."""
    from . import events
    if not isinstance(fields, dict):
        raise ApiError('The request body must be a JSON object', code='invalid_body')
    unknown = sorted(set(fields) - set(FIELDS))
    if 'secret' in unknown:
        raise ApiError("A webhook's secret is generated, never given: it is in the response that creates the webhook, "
                       'and POST .../rotate makes a new one', code='unknown_field')
    if unknown:
        raise ApiError(f"Unknown field(s): {', '.join(unknown)}", code='unknown_field')
    out = {}
    if 'url' in fields or not partial:
        out['url'] = check_url(fields.get('url'))
    if 'types' in fields or not partial:
        types = fields.get('types')
        if not isinstance(types, list) or not types or not all(isinstance(t, str) for t in types):
            raise ApiError(f"types is a list of the events to send: {', '.join(TYPES)}", code='invalid_body')
        wrong = sorted(set(types) - set(TYPES))
        if wrong:
            raise ApiError(f"No event type {', '.join(wrong)} - the types are {', '.join(TYPES)}",
                           code='invalid_body')
        out['types'] = [t for t in TYPES if t in types]
    if 'filters' in fields or not partial:
        filters = fields.get('filters') or {}
        if not isinstance(filters, dict) or not all(isinstance(v, str) and v for v in filters.values()):
            raise ApiError(f"filters maps {', '.join(FILTERS)} to a value each", code='invalid_body')
        wrong = sorted(set(filters) - set(FILTERS))
        if wrong:
            raise ApiError(f"No filter {', '.join(wrong)} - the filters are {', '.join(FILTERS)}", code='invalid_body')
        try:
            events.parse_filters(filters.get)
        except ValueError as error:
            raise ApiError(str(error), code='invalid_body') from None
        out['filters'] = dict(sorted(filters.items()))
    if 'active' in fields or not partial:
        active = fields.get('active', True)
        if not isinstance(active, bool):
            raise ApiError('active is true or false', code='invalid_body')
        out['active'] = active
    if 'as_key' in fields:
        as_key = fields['as_key']
        if as_key is not None:
            if not isinstance(as_key, str) or db.connection().execute(
                    'SELECT 1 FROM api_keys WHERE workspace = ? AND name = ?',
                    (scope.current(), as_key)).fetchone() is None:
                raise ApiError(f"No API key named '{as_key}' in this workspace", 404, code='key_not_found')
        out['as_key'] = as_key
    if 'description' in fields:
        description = fields['description']
        if description is not None and (not isinstance(description, str) or len(description) > 500):
            raise ApiError('description is text, at most 500 characters', code='invalid_body')
        out['description'] = description
    return out


def _validate_grace(grace_minutes):
    if grace_minutes is None:
        return DEFAULT_GRACE_MINUTES
    if isinstance(grace_minutes, bool) or not isinstance(grace_minutes, int) \
            or not 0 <= grace_minutes <= MAX_GRACE_MINUTES:
        raise ApiError(f'grace_minutes is a whole number of minutes from 0 to {MAX_GRACE_MINUTES} (a week)',
                       code='invalid_body')
    return grace_minutes


# --------------------------------------------------------------------------------------
# Store
# --------------------------------------------------------------------------------------

_COLUMNS = 'workspace, name, created_at, updated_at, details_json'


def _previous_live(details):
    until = details.get('previous_expires_at')
    return bool(details.get('previous_secret') and until and until > store.now())


def _load(conn, name, workspace=None):
    """(the stored details, the row) - or (None, None)."""
    row = conn.execute(f'SELECT {_COLUMNS} FROM webhooks WHERE workspace = ? AND name = ?',
                       (workspace or scope.current(), name)).fetchone()
    return (json.loads(row['details_json']), row) if row is not None else (None, None)


def _delivery(conn, workspace, name):
    row = conn.execute('SELECT last_event_id, lease_until, details_json FROM webhook_deliveries '
                       'WHERE workspace = ? AND name = ?', (workspace, name)).fetchone()
    return (json.loads(row['details_json']), row) if row is not None else ({}, None)


def _view(row, delivery, delivery_row):
    """A webhook as the API shows it: never its secret."""
    details = json.loads(row['details_json'])
    failing_since = delivery.get('failing_since')
    return {'name': row['name'], 'url': details.get('url'), 'types': details.get('types', []),
            'filters': details.get('filters', {}), 'active': details.get('active', True),
            'as_key': details.get('as_key'), 'description': details.get('description'),
            'created_at': row['created_at'], 'updated_at': row['updated_at'],
            'previous_expires_at': details['previous_expires_at'] if _previous_live(details) else None,
            'delivery': {'last_event_id': delivery_row['last_event_id'] if delivery_row is not None else None,
                         'delivered': delivery.get('delivered', 0), 'dropped': delivery.get('dropped', 0),
                         'last_delivered_at': delivery.get('last_delivered_at'),
                         'last_attempt_at': delivery.get('last_attempt_at'),
                         'next_attempt_at': _stamp(delivery.get('next_attempt')),
                         'attempts': delivery.get('attempts', 0), 'last_error': delivery.get('last_error'),
                         'last_error_at': delivery.get('last_error_at'), 'failing_since': failing_since,
                         'failing': _failing(delivery)}}


def _stamp(epoch):
    return datetime.fromtimestamp(epoch).strftime(_TIME) if epoch else None


def _failing(delivery, now=None):
    since = delivery.get('failing_since')
    if not since:
        return False
    return (now or datetime.now()) - datetime.strptime(since, _TIME) >= timedelta(seconds=FAILING_AFTER)


def list_all():
    workspace = scope.current()
    conn = db.connection()
    found = []
    for row in conn.execute(f'SELECT {_COLUMNS} FROM webhooks WHERE workspace = ? ORDER BY name',
                            (workspace,)).fetchall():
        found.append(_view(row, *_delivery(conn, workspace, row['name'])))
    return found


def get(name):
    conn = db.connection()
    _details, row = _load(conn, name)
    if row is None:
        raise _not_found(name)
    return _view(row, *_delivery(conn, scope.current(), name))


def _write(conn, name, details, created_at, timestamp):
    conn.execute("""
        INSERT INTO webhooks (workspace, name, created_at, updated_at, details_json) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(workspace, name) DO UPDATE SET updated_at = excluded.updated_at,
          details_json = excluded.details_json
    """, (scope.current(), name, created_at, timestamp, json.dumps(details)))


def _start_cursor():
    """Where a new webhook starts: after the newest event now - it hears what happens from its creation on."""
    from . import events
    try:
        return events._newest_id() or 0
    except Exception:  # noqa: BLE001 - the run store unreachable: from the start of what it keeps
        return 0


def _signing(details, url=None):
    """What a webhook's signatures reach through the server, for secretrefs.refuse_member_references(): its secrets
    as written - a ${VAR} or a provider's reference, if a configuration file gave one - and where they go."""
    found = {'url': details.get('url') if url is None else url,
             'secret': store._decrypt_password(details.get('secret') or '')}
    if _previous_live(details):
        found['previous_secret'] = store._decrypt_password(details.get('previous_secret') or '')
    return found


def _refuse_member_reference(after, before=None):
    """A webhook signs with its secret: one that is a reference to a server secret - the allow-lists are the whole
    server's - is set, or sent somewhere new, by a server-wide role alone, as a connection's password is (ADR 0023;
    the review of 2026-12-11). A member still switches it on and off, changes what it hears, and rotates it to a
    secret of the server's making."""
    from . import secretrefs
    secretrefs.refuse_member_references(after, before, capability='webhooks.write')


def create(name, fields, secret=None):
    """Save a new webhook with a new secret (or ``secret``, from a configuration file). Returns (the webhook, the
    secret) - the only time it is shown."""
    _check_name(name)
    fields = validate(fields)
    if secret:
        _refuse_member_reference({'url': fields.get('url'), 'secret': secret})
    secret = secret or new_secret()
    cursor = _start_cursor()
    with db.transaction() as conn:
        if _load(conn, name)[1] is not None:
            raise ApiError(f"A webhook named '{name}' already exists", 409, code='webhook_exists')
        timestamp = store.now()
        _write(conn, name, {**fields, 'secret': store._encrypt_password(secret)}, timestamp, timestamp)
        conn.execute('DELETE FROM webhook_deliveries WHERE workspace = ? AND name = ?', (scope.current(), name))
        conn.execute("INSERT INTO webhook_deliveries (workspace, name, last_event_id, lease_until, details_json) "
                     "VALUES (?, ?, ?, NULL, '{}')", (scope.current(), name, cursor))
    wake()
    return get(name), secret


def update(name, changes):
    """Change any field but the secret - rotate() it. Switching a webhook back on resumes from where it stopped; a
    changed URL starts its retries afresh."""
    fields = validate(changes, partial=True)
    with db.transaction() as conn:
        details, row = _load(conn, name)
        if row is None:
            raise _not_found(name)
        before = dict(details)
        if 'url' in fields:
            _refuse_member_reference(_signing(details, fields['url']), _signing(details))
        details.update(fields)
        _write(conn, name, details, row['created_at'], store.now())
        if fields.get('url', before.get('url')) != before.get('url') or (fields.get('active') and not before.get(
                'active', True)):
            delivery, _ = _delivery(conn, scope.current(), name)
            delivery.update(attempts=0, next_attempt=None)
            conn.execute('UPDATE webhook_deliveries SET details_json = ? WHERE workspace = ? AND name = ?',
                         (json.dumps(delivery), scope.current(), name))
    wake()
    return get(name)


def rotate(name, grace_minutes=None):
    """A new secret, returned once; the old one signs too for `grace_minutes` (a day unless said; 0 stops it at once -
    for a leaked one). Refused while the one before is still in its grace period. Returns (the webhook, the secret)."""
    grace = _validate_grace(grace_minutes)
    secret = new_secret()
    with db.transaction() as conn:
        details, row = _load(conn, name)
        if row is None:
            raise _not_found(name)
        if _previous_live(details):
            raise ApiError(f"The secret this webhook had before its last rotation signs until "
                           f"{details['previous_expires_at']} - end that first (DELETE .../previous), or wait for it",
                           409, code='webhook_rotation_pending', previous_expires_at=details['previous_expires_at'])
        details.pop('previous_secret', None)
        details.pop('previous_expires_at', None)
        if grace:
            details['previous_secret'] = details['secret']
            details['previous_expires_at'] = (datetime.now() + timedelta(minutes=grace)).strftime(_TIME)
        details['secret'] = store._encrypt_password(secret)
        _write(conn, name, details, row['created_at'], store.now())
    return get(name), secret


def end_previous(name):
    """Stop signing with the old secret now. Returns when it would have stopped (None: there was none)."""
    with db.transaction() as conn:
        details, row = _load(conn, name)
        if row is None:
            raise _not_found(name)
        until = details['previous_expires_at'] if _previous_live(details) else None
        details.pop('previous_secret', None)
        details.pop('previous_expires_at', None)
        _write(conn, name, details, row['created_at'], store.now())
    return until


def delete(name):
    with db.transaction() as conn:
        if _load(conn, name)[1] is None:
            raise _not_found(name)
        conn.execute('DELETE FROM webhooks WHERE workspace = ? AND name = ?', (scope.current(), name))
        conn.execute('DELETE FROM webhook_deliveries WHERE workspace = ? AND name = ?', (scope.current(), name))


def stored_all():
    """[(name, stored details)] of this workspace's webhooks - their secrets as stored - for configuration as code
    (configcode.py)."""
    return [(row['name'], json.loads(row['details_json'])) for row in db.connection().execute(
        'SELECT name, details_json FROM webhooks WHERE workspace = ? ORDER BY name', (scope.current(),)).fetchall()]


def set_secret(name, secret):
    """Replace the secret with ``secret`` - a configuration file's ${VAR} reference - at once, with no grace: the file
    says which one signs."""
    with db.transaction() as conn:
        details, row = _load(conn, name)
        if row is None:
            raise _not_found(name)
        _refuse_member_reference({'url': details.get('url'), 'secret': secret},
                                 {'url': details.get('url'), 'secret': store._decrypt_password(details['secret'])})
        details['secret'] = store._encrypt_password(secret)
        details.pop('previous_secret', None)
        details.pop('previous_expires_at', None)
        _write(conn, name, details, row['created_at'], store.now())


def _secrets(details):
    """The secrets each POST is signed with: the current one - a ${VAR} or a secret provider's reference expanded where
    the server runs - and the one before a rotation, while it lasts."""
    found = [store._expand_env(store._decrypt_password(details['secret']))]
    if _previous_live(details):
        found.append(store._expand_env(store._decrypt_password(details['previous_secret'])))
    return [s for s in found if s]


# --------------------------------------------------------------------------------------
# Sending: the SSRF rules, the request
# --------------------------------------------------------------------------------------

class Refused(Exception):
    """A target the SSRF rules don't allow: ``kind`` one of _REFUSED's keys, the message the detail for the log."""

    def __init__(self, kind, detail):
        super().__init__(detail)
        self.kind = kind


# What a delivery's `last_error` and a test send's `error` say: fixed words, never an exception's own text, which can
# carry a resolver's or the TLS library's internals - the detail goes to the server's log
_REFUSED = {
    'http': 'refused: http:// is allowed only to localhost, with QUERYAPIGATE_WEBHOOK_ALLOW_HTTP=1',
    'scheme': 'refused: not an https:// URL',
    'unresolved': 'refused: the host could not be resolved',
    'private': 'refused: the host resolves to an address that is not public - list the host in '
               'QUERYAPIGATE_WEBHOOK_ALLOWED_HOSTS to allow it',
    'no_address': 'refused: the host has no address',
}


def _reason(error):
    """Why a request got no answer, in fixed words (see _REFUSED)."""
    if isinstance(error, ssl.SSLCertVerificationError):
        return "TLS: the receiver's certificate is not valid for its host"
    if isinstance(error, ssl.SSLError):
        return 'TLS: the handshake failed'
    if isinstance(error, ConnectionRefusedError):
        return 'connection refused'
    if isinstance(error, (TimeoutError, socket.timeout)):
        return f'no answer within {TIMEOUT:g} s'
    if isinstance(error, ConnectionResetError):
        return 'connection reset'
    if isinstance(error, http.client.HTTPException):
        return 'not an HTTP answer'
    return 'connection failed'


def target(url, resolve=None):
    """(scheme, host, port, path, the addresses to connect to, in order) for ``url`` - resolved now, and every address
    checked. ``resolve``: getaddrinfo's stand-in, for tests. Raises Refused."""
    parts = urllib.parse.urlsplit(url)
    host = (parts.hostname or '').lower()
    port = parts.port or (443 if parts.scheme == 'https' else 80)
    if parts.scheme == 'http' and not (config.webhook_allow_http() and host in _LOOPBACK_NAMES):
        raise Refused('http', f'http://{host} is not localhost, or QUERYAPIGATE_WEBHOOK_ALLOW_HTTP is off')
    if parts.scheme not in ('https', 'http'):
        raise Refused('scheme', f'{parts.scheme}:// is not https://')
    try:
        found = (resolve or socket.getaddrinfo)(host, port, 0, socket.SOCK_STREAM)
    except (OSError, UnicodeError) as error:
        raise Refused('unresolved', f'{host} could not be resolved: {error}') from None
    addresses = []
    for family, _type, _proto, _name, sockaddr in found:
        if family not in (socket.AF_INET, socket.AF_INET6):
            continue
        address = ipaddress.ip_address(sockaddr[0].split('%', 1)[0])
        if not _allowed_address(address, host):
            raise Refused('private', f'{host} resolves to {address}, which is not a public address')
        if str(address) not in addresses:
            addresses.append(str(address))
    if not addresses:
        raise Refused('no_address', f'{host} has no address')
    path = parts.path or '/'
    if parts.query:
        path += '?' + parts.query
    path = urllib.parse.quote(path, safe="%/?:@!$&'()*+,;=-._~[]")  # as a browser writes it: a request line is ASCII
    return parts.scheme, _ascii_host(host), port, path, tuple(addresses)


def _ascii_host(host):
    """``host`` as DNS, the Host header and the certificate name it: an international name's `xn--` form."""
    if host.isascii():
        return host
    try:
        return host.encode('idna').decode('ascii')
    except UnicodeError:
        raise Refused('unresolved', f'{host} is not a host name') from None


def _proxy():
    """(host, port) of HTTPS_PROXY, or None."""
    raw = os.environ.get('HTTPS_PROXY') or os.environ.get('https_proxy')
    if not raw:
        return None
    parts = urllib.parse.urlsplit(raw if '://' in raw else f'http://{raw}')
    return (parts.hostname, parts.port or 8080) if parts.hostname else None


class _Deadline:
    """TIMEOUT seconds for a whole request - connecting, the TLS handshake, sending it and the answer's first line. A
    socket's own timeout starts again with every byte, so a receiver sending one now and then held a delivery thread
    for as long as it liked. At the deadline the connection is shut down, whatever it is doing."""

    def __init__(self, seconds):
        self._ends = time.monotonic() + seconds
        self._lock = threading.Lock()
        self._socket = None
        self._over = False
        self.passed = False
        self._timer = threading.Timer(seconds, self._end)
        self._timer.daemon = True
        self._timer.start()

    def connect(self, address, timeout=None, source_address=None):
        """socket.create_connection(), in the time left. A duplicate of the socket is kept to shut it down by: TLS
        takes the first one over."""
        left = self._ends - time.monotonic()
        if left <= 0:
            raise TimeoutError
        sock = socket.create_connection(address, left, source_address)
        with self._lock:
            if self._socket is not None:
                self._socket.close()
            self._socket = sock.dup()
        return sock

    def _end(self):
        with self._lock:
            if self._over:
                return
            self.passed = True
            if self._socket is not None:
                try:
                    self._socket.shutdown(socket.SHUT_RDWR)
                except OSError:  # closed already
                    pass

    def close(self):
        self._timer.cancel()
        with self._lock:
            self._over = True
            if self._socket is not None:
                self._socket.close()
                self._socket = None


def _connect_pinned(addresses, port, timeout, connect=socket.create_connection):
    """A socket to the first of ``addresses`` - the ones checked, in the resolver's order - that answers, as
    socket.create_connection() tries each address a name has: a receiver on IPv4 only is still reached when its name
    resolves to an IPv6 address first."""
    error = None
    for address in addresses:
        try:
            return connect((address, port), timeout)
        except OSError as failed:
            error = failed
    raise error if error is not None else OSError('no address to connect to')


class _PinnedHTTPS(http.client.HTTPSConnection):
    """An HTTPS connection to ``addresses`` - the ones checked - whose TLS names ``host``: the certificate is checked
    against the name, the socket goes to a checked address."""

    def __init__(self, host, port, addresses, **kwargs):
        super().__init__(host, port, **kwargs)
        self._addresses = addresses

    def connect(self):
        sock = _connect_pinned(self._addresses, self.port, self.timeout, self._create_connection)
        self.sock = self._context.wrap_socket(sock, server_hostname=self.host)


class _PinnedHTTP(http.client.HTTPConnection):
    def __init__(self, host, port, addresses, **kwargs):
        super().__init__(host, port, **kwargs)
        self._addresses = addresses

    def connect(self):
        self.sock = _connect_pinned(self._addresses, self.port, self.timeout, self._create_connection)


def _ssl_context():
    context = ssl.create_default_context()
    ca = os.environ.get('SSL_CERT_FILE')
    if ca and os.path.exists(ca):
        context.load_verify_locations(ca)
    return context


def post(url, body, headers, resolve=None):
    """POST ``body`` to ``url`` under the SSRF rules: (status, None) for an answer, or (None, reason) for none - within
    TIMEOUT seconds in all. Reads at most MAX_RESPONSE bytes of the answer, and keeps none of it."""
    try:
        scheme, host, port, path, addresses = target(url, resolve)
    except Refused as error:
        log.info('Webhook to %s refused: %s', url, error)
        return None, _REFUSED.get(error.kind, 'refused')
    default_port = 443 if scheme == 'https' else 80
    named = f'[{host}]' if ':' in host else host
    headers = {'Host': named if port == default_port else f'{named}:{port}', 'Content-Type': 'application/json',
               'User-Agent': f'QueryAPIGate/{__version__} (webhooks)', **headers}
    proxy = _proxy() if scheme == 'https' and not _no_proxy(host) else None
    deadline = _Deadline(TIMEOUT)
    try:
        if proxy is not None:
            conn = http.client.HTTPSConnection(proxy[0], proxy[1], timeout=TIMEOUT, context=_ssl_context())
            conn.set_tunnel(host, port)
        elif scheme == 'https':
            conn = _PinnedHTTPS(host, port, addresses, timeout=TIMEOUT, context=_ssl_context())
        else:
            conn = _PinnedHTTP(host, port, addresses, timeout=TIMEOUT)
        conn._create_connection = deadline.connect
        try:
            conn.request('POST', path, body=body, headers=headers)
            response = conn.getresponse()
            if deadline.passed:  # shut down midway through the headers: what was read isn't the whole answer
                raise TimeoutError
            try:
                response.read(MAX_RESPONSE)
            except (OSError, http.client.HTTPException):
                pass  # it has answered: the rest is read only to be polite
            return response.status, None
        finally:
            conn.close()
    except (OSError, http.client.HTTPException, UnicodeError) as error:
        log.info('Webhook to %s got no answer: %s: %s', url, type(error).__name__, error)
        return None, _reason(TimeoutError() if deadline.passed else error)
    finally:
        deadline.close()


def _no_proxy(host):
    raw = os.environ.get('NO_PROXY') or os.environ.get('no_proxy') or ''
    for entry in (e.strip().lower().lstrip('.') for e in raw.split(',') if e.strip()):
        if entry == '*' or host == entry or host.endswith('.' + entry):
            return True
    return False


def request_for(details, event_id, payload, now=None):
    """(body, headers) of the POST for one event."""
    body = json.dumps({'id': str(event_id), 'type': payload.get('type'), 'occurred_at': payload.get('occurred_at'),
                       'data': payload}, default=str, separators=(',', ':')).encode()
    msg_id, stamp = str(event_id), str(int(now or time.time()))
    signatures = ' '.join(sign(secret, msg_id, stamp, body) for secret in _secrets(details))
    return body, {'webhook-id': msg_id, 'webhook-timestamp': stamp, 'webhook-signature': signatures}


def send_test(name):
    """POST a `webhook.test` event to the webhook now: {'status', 'error', 'delivered'} - nothing else changes."""
    details, row = _load(db.connection(), name)
    if row is None:
        raise _not_found(name)
    payload = {'type': TEST, 'source': 'webhook', 'occurred_at': store.now(), 'webhook': name,
               'workspace': scope.current()}
    body, headers = request_for(details, f'test_{secrets.token_hex(8)}', payload)
    status, error = post(details['url'], body, headers)
    return {'status': status, 'error': error if error else (None if _ok(status) else f'HTTP {status}'),
            'delivered': _ok(status)}


def _ok(status):
    return status is not None and 200 <= status < 300


# --------------------------------------------------------------------------------------
# Delivery
# --------------------------------------------------------------------------------------

_wake = threading.Event()
_started = {'pid': None}
_newest_seen: deque = deque(maxlen=64)   # (monotonic time, newest event id) samples - PostgreSQL's settle (above)
_counts = {'delivered': 0, 'failed': 0, 'dropped': 0}
_counts_lock = threading.Lock()


def wake():
    _wake.set()


def _settled():
    """The newest event id that may be delivered now - None for no bound (SQLite)."""
    from . import events, runstore
    if runstore.enabled():
        return runstore.settled_id()
    if not db.is_postgres():
        return None
    now = time.monotonic()
    _newest_seen.append((now, events._newest_id()))
    settled = [newest for seen, newest in _newest_seen if now - seen >= SETTLE]
    return settled[-1] if settled else 0


def _take_lease(workspace, name, me):
    """Hold the webhook's lease for LEASE_SECONDS if it's free, lapsed or already ours: (cursor, delivery details), or
    None."""
    with db.transaction() as conn:
        delivery, row = _delivery(conn, workspace, name)
        if row is None:
            conn.execute("INSERT INTO webhook_deliveries (workspace, name, last_event_id, lease_until, details_json) "
                         "VALUES (?, ?, ?, NULL, '{}')", (workspace, name, _start_cursor()))
            delivery, row = _delivery(conn, workspace, name)
        now = time.time()
        if row['lease_until'] and row['lease_until'] > now and delivery.get('instance') != me:
            return None
        delivery['instance'] = me
        conn.execute('UPDATE webhook_deliveries SET lease_until = ?, details_json = ? WHERE workspace = ? AND name = ?',
                     (now + LEASE_SECONDS, json.dumps(delivery), workspace, name))
        return row['last_event_id'], delivery


def _save(workspace, name, me, cursor, delivery):
    """Move the cursor and keep the delivery's state - unless another instance took the lease meanwhile."""
    with db.transaction() as conn:
        current, row = _delivery(conn, workspace, name)
        if row is None or current.get('instance') != me:
            return False
        conn.execute('UPDATE webhook_deliveries SET last_event_id = ?, lease_until = ?, details_json = ? '
                     'WHERE workspace = ? AND name = ?',
                     (cursor, time.time() + LEASE_SECONDS, json.dumps(delivery), workspace, name))
        return True


def _pending(workspace, details, cursor, upto):
    """The next page of events after ``cursor`` this webhook may see: [(id, payload dict)], oldest first, and the id the
    page reached (the cursor moves past events of other types too)."""
    from . import events
    filters = dict(details.get('filters') or {})
    as_key = details.get('as_key')
    since = events._key_since(as_key, workspace) if as_key else None
    page = events._replay_page(cursor, as_key, filters, since, workspace, upto)
    if upto is not None:
        page = [row for row in page if row[0] <= upto]
    reached = cursor
    wanted = []
    types = set(details.get('types') or ())
    for event_id, payload_json in page:
        reached = max(reached, event_id)
        payload = json.loads(payload_json)
        if payload.get('type') in types:
            wanted.append((event_id, payload))
    return wanted, reached, len(page)


def _expiring(payload, now):
    """Whether the event is about to age out of the log: given up on, and counted as dropped."""
    hours = config.events_retention_hours()
    if not hours:
        return False
    try:
        occurred = datetime.strptime(str(payload.get('occurred_at'))[:19], _TIME)
    except ValueError:
        return False
    return now - occurred > timedelta(hours=hours) - timedelta(seconds=DROP_MARGIN)


def deliver_once(workspace, name, me=None, resolve=None, now=None):
    """One round for a webhook: take its lease, POST what's due after its cursor, in order, until one fails or none is
    left - or ROUND_SECONDS have passed: the next round goes on from there, after the other webhooks had their turn.
    Returns how many were delivered, or None when it isn't due or another instance holds it."""
    from . import instances
    me = me or instances.instance_id()
    details, row = _load(db.connection(), name, workspace)
    if row is None or not details.get('active', True):
        return None
    taken = _take_lease(workspace, name, me)
    if taken is None:
        return None
    cursor, delivery = taken
    if delivery.get('next_attempt') and delivery['next_attempt'] > time.time():
        return None
    upto = _settled()
    delivered = 0
    ends = time.monotonic() + ROUND_SECONDS
    with scope.using(workspace):
        while True:
            wanted, reached, read = _pending(workspace, details, cursor, upto)
            for event_id, payload in wanted:
                if _expiring(payload, now or datetime.now()):
                    delivery['dropped'] = delivery.get('dropped', 0) + 1
                    _count('dropped')
                    cursor = event_id
                    continue
                body, headers = request_for(details, event_id, payload)
                status, error = post(details['url'], body, headers, resolve)
                delivery['last_attempt_at'] = store.now()
                if not _ok(status):
                    _count('failed')
                    attempts = delivery.get('attempts', 0) + 1
                    redirect = status is not None and 300 <= status < 400
                    delivery.update(attempts=attempts,
                                    next_attempt=time.time() + BACKOFF[min(attempts, len(BACKOFF)) - 1],
                                    last_error=error or f'HTTP {status}' + (' (redirects are not followed)'
                                                                            if redirect else ''),
                                    last_error_at=store.now(),
                                    failing_since=delivery.get('failing_since') or store.now())
                    _save(workspace, name, me, cursor, delivery)
                    return delivered
                cursor = event_id
                delivered += 1
                _count('delivered')
                delivery.update(delivered=delivery.get('delivered', 0) + 1, last_delivered_at=store.now(),
                                attempts=0, next_attempt=None, failing_since=None, last_error=None)
                if not _save(workspace, name, me, cursor, delivery):  # the lease lost: another instance goes on
                    return delivered
                if time.monotonic() >= ends:
                    _wake.set()
                    return delivered
            cursor = max(cursor, reached)  # past every event of the page: delivered, dropped or not wanted
            if not _save(workspace, name, me, cursor, delivery) or read < events_page():
                return delivered


def events_page():
    from . import events
    return events._REPLAY_PAGE


def _count(what):
    with _counts_lock:
        _counts[what] += 1


def _due():
    """Every active webhook, every workspace: [(workspace, name)]."""
    rows = db.connection().execute('SELECT workspace, name, details_json FROM webhooks').fetchall()
    return [(row['workspace'], row['name']) for row in rows if json.loads(row['details_json']).get('active', True)]


def _run():
    pool = ThreadPoolExecutor(max_workers=WORKERS, thread_name_prefix='queryapigate-webhook')
    running: dict = {}
    while True:
        _wake.wait(INTERVAL)
        _wake.clear()
        try:
            _submit(pool, running)
        except Exception:  # noqa: BLE001 - the store unavailable: the next round tries again
            log.exception('Webhooks: could not list webhooks to deliver')


def _submit(pool, running):
    """A round for every webhook that isn't in one still: they don't wait for each other, only for a free thread.
    ``running``: {(workspace, name): its future}, kept between calls."""
    for key, future in list(running.items()):
        if not future.done():
            continue
        del running[key]
        if future.exception() is not None:  # one webhook's trouble: its next round tries again
            log.error('Webhooks: a delivery round failed', exc_info=future.exception())
    for key in _due():
        if key not in running:
            running[key] = pool.submit(deliver_once, *key)


def release_leases(me=None):
    """At a clean exit: give back this instance's leases, so another takes over at once."""
    from . import instances
    me = me or instances.instance_id()
    try:
        with db.transaction() as conn:
            for row in conn.execute('SELECT workspace, name, details_json FROM webhook_deliveries').fetchall():
                if json.loads(row['details_json'] or '{}').get('instance') == me:
                    conn.execute('UPDATE webhook_deliveries SET lease_until = NULL WHERE workspace = ? AND name = ?',
                                 (row['workspace'], row['name']))
    except Exception:  # noqa: BLE001 - at exit the store may be gone: the leases lapse by themselves
        pass


def start():
    """The delivery thread, once per process, when webhooks are on."""
    if not AUTO_START or not enabled() or _started['pid'] == os.getpid():
        return
    _started['pid'] = os.getpid()
    import atexit
    atexit.register(release_leases)
    threading.Thread(target=_run, name='queryapigate-webhooks', daemon=True).start()


# --------------------------------------------------------------------------------------
# Alerts, metrics
# --------------------------------------------------------------------------------------

def failing(workspace=None):
    """[(workspace, name, delivery details)] of the webhooks failing now - in ``workspace``, or every one."""
    conn = db.connection()
    rows = conn.execute('SELECT d.workspace, d.name, d.details_json, w.details_json AS webhook '
                        'FROM webhook_deliveries d JOIN webhooks w ON w.workspace = d.workspace AND w.name = d.name'
                        ).fetchall()
    found = []
    for row in rows:
        if workspace is not None and row['workspace'] != workspace:
            continue
        if not json.loads(row['webhook']).get('active', True):
            continue
        delivery = json.loads(row['details_json'] or '{}')
        if _failing(delivery):
            found.append((row['workspace'], row['name'], delivery))
    return found


def metrics_lines():
    if not enabled():
        return []
    with _counts_lock:
        counts = dict(_counts)
    lines = ['# HELP queryapigate_webhook_deliveries_total Webhook POSTs by this process: delivered (2xx), failed '
             '(retried later) and dropped (aged out of the event log undelivered).',
             '# TYPE queryapigate_webhook_deliveries_total counter']
    lines += [f'queryapigate_webhook_deliveries_total{{outcome="{what}"}} {counts[what]}'
              for what in ('delivered', 'failed', 'dropped')]
    try:
        count = len(failing())
    except Exception:  # noqa: BLE001 - /metrics answers without it
        return lines
    lines += ['# HELP queryapigate_webhooks_failing Webhooks that have acknowledged nothing for 24 hours.',
              '# TYPE queryapigate_webhooks_failing gauge', f'queryapigate_webhooks_failing {count}']
    return lines
