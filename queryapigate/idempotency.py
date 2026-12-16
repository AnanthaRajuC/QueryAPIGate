"""`Idempotency-Key` on REST writes (2026-12-01; the IETF httpapi draft's header): a client that retries a write after a
timeout or a dropped connection - not knowing whether it ran - gets the first answer back instead of a second write.
Before, only an AI agent's insert over MCP had this (agentwrites.py's idempotency_key).

It applies to a statement that writes - a saved query's (`/q/`) or ad-hoc (`/execute_sql`) - sent with the header,
and to any call sent as a job (`Prefer: respond-async`, jobs.py): a retried submit gets the same job back, not a
second one. A read run at once ignores it: running a read again changes nothing.

- **First use:** the key is claimed (a store row, `running`), the write runs, and its answer is kept for a day.
- **The same key again, the same request:** that answer, replayed - `Idempotent-Replayed: true`, nothing run.
- **The same key, another request** (another query, version, parameters, SQL or format): `422 idempotency_key_reused`.
- **While the first is still running:** `409 idempotency_in_progress`, `Retry-After: 1`.
- **Only a write that succeeded is kept.** Any other answer - a 4xx or a 5xx, a 429 - releases the key, so a retry
  runs again: a statement that failed changed nothing, so there's no second write to stop, and what it failed on may
  be fixed by then (a database file that didn't exist yet, a grant since given). Keeping it replayed a stale error for
  a day (found running the merged build, 2026-12-01).

A key is the caller's own (workspace, key or user): two callers never see each other's - nor does a new API key given a
deleted one's name, or the same caller once what they may read has changed (422, as for another request). It's kept
hashed. A process that stops mid-write leaves its row `running`: after the lease (the query timeout and a minute; a day
when there is no query timeout) another call may take it over - only then, as by then the write either ran or never
will. A write that outlives its lease all the same keeps nothing: the row is another call's by then.

An answer larger than MAX_KEPT_BYTES isn't kept: the key still stops a second write, and a retry gets
`409 idempotency_response_not_kept`.
"""
import base64
import hashlib
import json
import logging
import re
import time

from flask import Response, g, request

from . import apikeys, config, db, scope
from .errors import ApiError

log = logging.getLogger('queryapigate')

HEADER = 'Idempotency-Key'
REPLAYED = 'Idempotent-Replayed'
KEPT_SECONDS = 24 * 3600
MAX_KEPT_BYTES = 1024 * 1024
_KEY_RE = re.compile(r'^[\x21-\x7e]{1,255}$')  # visible ASCII, as a structured-field string holds
_KEPT_HEADERS = ('Content-Type', 'Content-Disposition', 'X-Page', 'X-Page-Size', 'X-Row-Count', 'X-Has-More',
                 'Location', 'Preference-Applied', 'Retry-After')  # the last three: a job's 202 (jobs.py)
_MINE = "workspace = ? AND caller = ? AND key_hash = ? AND lease_until = ? AND status = 'running'"
_RELEASE = f'DELETE FROM idempotency_keys WHERE {_MINE}'
_PRUNE_EVERY = 600.0
_last_pruned = 0.0


def requested():
    """The request's Idempotency-Key, unquoted, or None - a malformed one is a 400."""
    raw = request.headers.get(HEADER)
    if raw is None:
        return None
    key = raw.strip()
    if len(key) >= 2 and key[0] == key[-1] == '"':  # sent as a structured-field string, as the draft writes it
        key = key[1:-1]
    if not _KEY_RE.match(key):
        raise ApiError(f'{HEADER} must be 1 to 255 visible ASCII characters', code='invalid_idempotency_key')
    return key


def _sha(text):
    return hashlib.sha256(text.encode() if isinstance(text, str) else text).hexdigest()


def _fingerprint(what):
    """The request a key was first used with: method, path, query string and body - and what the server made of it
    (``what``: the query and version that ran, or the statement), so the same bytes meaning another write differ."""
    args = sorted((k, v) for k, v in request.args.items(multi=True))
    from . import jobs
    caller = {name: value for name, value in jobs.identity(g.permission).items() if name != 'claims'}
    return _sha(json.dumps([request.method, request.path, args, _sha(request.get_data(cache=True)), what, caller,
                            apikeys.grants_digest(g.permission)], sort_keys=True, default=str))


def _lease_seconds():
    timeout = config.effective_timeout(None)
    return timeout + 60 if timeout else KEPT_SECONDS


def _prune(conn, now):
    global _last_pruned
    if now - _last_pruned < _PRUNE_EVERY:
        return
    _last_pruned = now
    conn.execute("DELETE FROM idempotency_keys WHERE lease_until < ? AND status = 'done'", (now,))


def begin(caller, what):
    """Claim this request's Idempotency-Key before a write runs: None to go ahead (finish() keeps the answer), or the
    Response to send instead - the first answer, replayed. Raises for a key in use by another request, or running.
    Without the header: None, and nothing kept."""
    key = requested()
    if key is None:
        return None
    workspace, key_hash, fingerprint = scope.current(), _sha(key), _fingerprint(what)
    now = time.time()
    with db.transaction() as conn:
        _prune(conn, now)
        row = conn.execute('SELECT fingerprint, status, lease_until, response_json FROM idempotency_keys '
                           'WHERE workspace = ? AND caller = ? AND key_hash = ?',
                           (workspace, caller, key_hash)).fetchone()
        if row is not None and row['lease_until'] < now:  # forgotten, or abandoned mid-write by a stopped process
            conn.execute('DELETE FROM idempotency_keys WHERE workspace = ? AND caller = ? AND key_hash = ?',
                         (workspace, caller, key_hash))
            row = None
        if row is None:
            lease = now + _lease_seconds()
            conn.execute('INSERT INTO idempotency_keys (workspace, caller, key_hash, fingerprint, status, created_at, '
                         "lease_until) VALUES (?, ?, ?, ?, 'running', ?, ?)",
                         (workspace, caller, key_hash, fingerprint, now, lease))
            g.idempotency = (workspace, caller, key_hash, lease)  # the lease tells this claim from a later one
            return None
    if row['fingerprint'] != fingerprint:
        raise ApiError(f'This {HEADER} was used with another request - use a new key for a new write', 422,
                       code='idempotency_key_reused')
    if row['status'] == 'running':
        raise ApiError(f'A request with this {HEADER} is still running - retry when it finishes', 409,
                       code='idempotency_in_progress', retry_after=1)
    kept = json.loads(row['response_json']) if row['response_json'] else None
    if kept is None or kept.get('body') is None:
        raise ApiError(f'This write already ran with this {HEADER}; its answer was too large to keep', 409,
                       code='idempotency_response_not_kept')
    response = Response(base64.b64decode(kept['body']), status=kept['status'])
    for name, value in kept['headers']:
        response.headers[name] = value
    response.headers[REPLAYED] = 'true'
    return response


def finish(response):
    """Keep ``response`` for the key begin() claimed, when the write succeeded - else release the key, so the retry
    runs."""
    claimed = g.pop('idempotency', None)
    if claimed is None:
        return
    try:
        if not 200 <= response.status_code < 300 or response.is_streamed:
            with db.transaction() as conn:
                conn.execute(_RELEASE, claimed)
            return
        body = response.get_data()
        kept = {'status': response.status_code,
                'headers': [(name, response.headers[name]) for name in _KEPT_HEADERS if name in response.headers],
                'body': base64.b64encode(body).decode() if len(body) <= MAX_KEPT_BYTES else None}
        with db.transaction() as conn:
            conn.execute("UPDATE idempotency_keys SET status = 'done', lease_until = ?, response_json = ? "
                         f'WHERE {_MINE}', (time.time() + KEPT_SECONDS, json.dumps(kept), *claimed))
    except Exception:  # noqa: BLE001 - the write's answer still goes out; the key stays running until its lease ends
        log.exception('Could not keep the answer for an %s', HEADER)


def abandon():
    """Release a key whose request ended without finish() - an exception past every handler."""
    claimed = g.pop('idempotency', None)
    if claimed is None:
        return
    try:
        with db.transaction() as conn:
            conn.execute(_RELEASE, claimed)
    except Exception:  # noqa: BLE001 - its lease ends it
        log.exception('Could not release an %s', HEADER)
