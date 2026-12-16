"""Async jobs (ADR 0035, experimental): a call sent with `Prefer: respond-async` (RFC 7240) is answered `202 Accepted`
with a `Location` to poll, and run later by a runner thread - so a query that takes minutes can be an API.

**Submitting.** `/q/<name>` and `/execute_sql` check everything a synchronous call checks - grants, the query's reach,
the parameters against their rules, the body's size, rate limits and quotas - then, instead of running, call submit().
A call that would be refused is refused the same way, at once. A job counts as a call when it is accepted
(app.decorate()); its rows count as they are produced. `page`, `page_size` and `cursor` don't apply: a job runs the
whole result, as `?stream=true` does, in one of JOB_FORMATS. A caller has at most QUERYAPIGATE_JOB_MAX_QUEUED jobs
queued or running (429 `too_many_jobs`). With jobs off, a MongoDB saved query, MCP or a live query, the preference is
ignored, as RFC 7240 allows: the answer is the synchronous one, with no `Preference-Applied`.

**Running.** The queue is the `jobs` table. Each `queryapigate serve` process runs QUERYAPIGATE_JOB_WORKERS runner
threads (start()), which claim queued jobs oldest first under a lease that a renewer thread extends while they work.
A job runs as its caller **as they are when it starts** (resolve()): their key, role or administrator is looked up
again, so a key revoked or expired while the job waited fails it (`unauthorized`). It runs through the same view as a
call (`run_named_query()`, `execute_sql_endpoint()`), in a request context of its own with `transport: "job"` -
history, masking, max_concurrent, the query's own limits, tracing all apply. A read is streamed; a write runs as the
paged call does, a page as large as the server allows. QUERYAPIGATE_JOB_TIMEOUT, not QUERYAPIGATE_QUERY_TIMEOUT,
bounds it (app.get_timeout()); a key's own query_timeout still does.

A lease that lapses - its process gone - puts a read back in the queue once; a second lapse, or any lapse of a write
(which may have committed), fails it with `job_interrupted`.

**Cancelling** (DELETE): a queued job never runs. A running one is stopped at its next row - the renewer sees the
request (on any instance: it's a column) and the runner closes the stream, which ends the statement. A statement that
has produced no row yet runs until it does or its timeout ends it: the engines have no interrupt to call from another
thread. A write already committed stays committed.

**The result** is kept gzipped in the store, up to QUERYAPIGATE_JOB_RESULT_MAX_BYTES (else `job_result_too_large`:
an export is the way to deliver more), for QUERYAPIGATE_JOB_RETENTION_HOURS; after that `/result` is `410
job_result_expired`. The job's record is kept RECORD_DAYS. A job and its result are its caller's: anyone else gets
`404 job_not_found`, as for one that never existed. An administrator whose role has `jobs.read` sees every job's
status in their workspace - never its rows, its parameters or its SQL - and with `jobs.cancel` may cancel one.

When a job ends, a `job.finished` event goes to the event log - its id, status, query, rows and `result_url`, never
rows - for an SSE stream or a webhook (webhooks.py) to carry.
"""
import base64
import gzip
import io
import json
import logging
import os
import secrets
import threading
import time
from datetime import datetime, timedelta

from flask import Blueprint, Response, g, jsonify, request

from . import adminroles, apikeys, config, db, scope, store
from .errors import ApiError

log = logging.getLogger('queryapigate')

bp = Blueprint('jobs', __name__, url_prefix='/api/v1/jobs')

FINISHED = 'job.finished'
JOB_FORMATS = ('json', 'ndjson', 'csv', 'tsv', 'parquet')
STATUSES = ('queued', 'running', 'succeeded', 'failed', 'cancelled')
ACTIVE = ('queued', 'running')
LEASE_SECONDS = 60.0
RENEW_EVERY = 10.0        # seconds between lease renewals - and cancel checks - for the jobs this process runs
POLL_SECONDS = 2.0        # how often an idle runner looks for work another instance queued
SWEEP_EVERY = 60.0
RECORD_DAYS = 7
RETRY_AFTER = 2           # seconds a poll of a queued or running job is asked to wait
MAX_ATTEMPTS = 2          # a read whose runner stopped is run again once
_CHUNK = 64 * 1024
_LIST_LIMIT = 50
_LIST_MAX = 200
AUTO_START = True         # tests turn the threads off and call run_next() / sweep()

_wake = threading.Event()
_running: dict[str, threading.Event] = {}   # this process's running jobs: id -> set when a cancel is asked for
_running_lock = threading.Lock()
_started = {'pid': None}


# ---- the preference ----

def requested():
    """Whether the request prefers `respond-async` (RFC 7240 §4.1): a token among the Prefer headers' comma-separated
    preferences, its name case-insensitive."""
    for header in request.headers.getlist('Prefer'):
        for preference in header.split(','):
            name = preference.split(';', 1)[0].split('=', 1)[0].strip().lower()
            if name == 'respond-async':
                return True
    return False


def wanted():
    """Whether this call is to be a job: jobs on, a REST call (not MCP, a live query or a job's own run), and asked."""
    return config.jobs() and g.get('transport', 'rest') == 'rest' and requested()


# ---- who a job belongs to, and who runs it ----

def identity(permission):
    """What to resolve the caller by again when the job runs (resolve()), and to tell its owner by."""
    via = permission.via
    if via == 'open':
        return {'kind': 'open'}
    if via == 'break-glass':
        return {'kind': 'break-glass', 'name': permission.name}
    if via is not None:  # an administrator: an admin token or a Console session
        return {'kind': 'admin', 'name': permission.name, 'via': via}
    if permission.claims is not None:
        return {'kind': 'user', 'name': permission.name, 'claims': permission.claims}
    row = db.connection().execute('SELECT created_at FROM api_keys WHERE workspace = ? AND name = ?',
                                  (permission.workspace, permission.name)).fetchone()
    return {'kind': 'key', 'name': permission.name, 'created_at': row['created_at'] if row else None}


def _same_owner(job_identity, permission):
    """Whether ``permission`` is the caller who submitted the job: the same kind and name - and for a key, the same key,
    not a newer one given a deleted key's name (ADR 0021)."""
    mine = identity(permission)
    if mine['kind'] != job_identity.get('kind') or mine.get('name') != job_identity.get('name'):
        return False
    return mine['kind'] != 'key' or mine.get('created_at') == job_identity.get('created_at')


def resolve(job_identity, workspace, client_ip=None):
    """The caller as they are now, in ``workspace``, or None: a key deleted, replaced, deactivated, expired or now
    refusing the address the job was sent from; an administrator gone, inactive or no longer a member there; a
    signed-in user's role gone; the shared key unset; a server no longer open. A signed-in user's token was verified
    when the job was submitted - its claims are kept, and their role is looked up again."""
    kind = job_identity.get('kind')
    with scope.using(workspace):
        if kind == 'open':
            return None if apikeys.auth_required() else apikeys.OPEN._replace(workspace=workspace)
        if kind == 'break-glass':
            if not config.api_key():
                return None
            return apikeys.Permission(name='admin', admin=True, connections=apikeys.ALL_CONNECTIONS,
                                      allow_writes=True, queries=apikeys.ALL_QUERIES, rate_limit=None,
                                      allowed_write_ops=None, role='owner', via='break-glass', workspace=workspace)
        if kind == 'admin':
            from . import admins
            admin = admins.get_admin(job_identity.get('name'))
            if admin is None or not admin['active']:
                return None
            if job_identity.get('via') == 'token' and config.sso_only() and admins.linked(admin):
                return None
            permission = admins.permission_for(admin, job_identity.get('via'), workspace)
            if permission.role is None:
                return None
            if not permission.server_wide and workspace not in (permission.memberships or {}):
                return None
            return permission
        if kind == 'user':
            from . import jwtauth
            if not config.jwt_enabled():
                return None
            _, role = jwtauth._role_for(job_identity.get('claims') or {})
            if role is None or not apikeys.ip_allowed(role, client_ip):
                return None
            return apikeys.permission_from_grants(job_identity.get('name'), role,
                                                  claims=job_identity.get('claims') or {}, workspace=workspace)
        if kind == 'key':
            row = db.connection().execute(
                'SELECT workspace, name, hash, active, expires_at, created_at, details_json, previous_hash, '
                'previous_expires_at FROM api_keys WHERE workspace = ? AND name = ?',
                (workspace, job_identity.get('name'))).fetchone()
            if row is None or row['created_at'] != job_identity.get('created_at'):
                return None
            entry = apikeys._row_to_entry(row)
            if not entry.get('active', True) or apikeys.is_expired(entry) or not apikeys.ip_allowed(entry, client_ip):
                return None
            return apikeys.permission_from_grants(row['name'], entry, workspace=workspace)
    return None


# ---- submitting ----

def _now():
    return store.now()


def _view(row, own):
    """A job as the API shows it: to its owner, with the call it was sent with; to an administrator who isn't its
    owner, its status only - never its parameter values, SQL or rows."""
    details = json.loads(row['details_json'])
    call = details.get('call', {})
    base = _base(row['workspace'])
    view = {'id': row['id'], 'status': row['status'], 'query': row['query_name'], 'kind': call.get('kind'),
            'version': call.get('version'), 'connection': call.get('connection'), 'format': call.get('format'),
            'writes': bool(call.get('writes')), 'created_at': row['created_at'], 'started_at': row['started_at'],
            'finished_at': row['finished_at'], 'rows': details.get('rows'),
            'cancel_requested': bool(row['cancel_requested'])}
    if row['status'] == 'succeeded':
        view['result_url'] = f'{base}/api/v1/jobs/{row["id"]}/result'
        expires = row['result_expires_at']
        view['result_expires_at'] = (datetime.fromtimestamp(expires).strftime('%Y-%m-%d %H:%M:%S')
                                     if expires else None)
        view['result_bytes'] = details.get('result_bytes')
    if details.get('error'):
        view['error'] = details['error']
    if own:
        view['request'] = {'query_string': call.get('args', []), 'body': call.get('body', {})}
    else:
        view['caller'] = row['caller']
    return view


def _base(workspace):
    return '' if workspace == db.DEFAULT_WORKSPACE else f'/w/{workspace}'


def submit(kind, ref, query_name, version, connection, output_format, writes, body, uuid=None):
    """Queue this request's call as a job, once every check has passed: the 202. ``kind`` 'saved' (``ref`` the name in
    the path, ``version`` the one checked - the one that will run, and its
    ``uuid``) or 'adhoc'; ``body`` the JSON body as sent."""
    from . import app as app_module
    from . import keyset
    if any(request.args.get(name) for name in ('page', 'page_size', keyset.PARAMETER)):
        raise ApiError('A job runs the whole result: page, page_size and cursor do not apply with respond-async',
                       code='invalid_paging')
    if output_format not in JOB_FORMATS:
        raise ApiError(f"A job's result is one of these formats: {', '.join(JOB_FORMATS)}", code='invalid_format')
    permission = g.permission
    caller = app_module.caller_key_name()
    workspace = scope.current()
    args = [[name, value] for name, value in request.args.items(multi=True) if name != 'stream']
    job_id = f'job_{secrets.token_hex(16)}'
    details = {'call': {'kind': kind, 'ref': ref, 'version': version, 'uuid': uuid, 'connection': connection,
                        'format': output_format, 'writes': bool(writes), 'args': args, 'body': body or {}},
               'identity': identity(permission), 'client_ip': request.remote_addr,
               'request_id': g.get('request_id')}
    now = _now()
    limit = config.job_max_queued()
    with db.transaction() as conn:
        active = conn.execute("SELECT COUNT(*) FROM jobs WHERE workspace = ? AND caller = ? "
                              "AND status IN ('queued', 'running')", (workspace, caller)).fetchone()[0]
        if active >= limit:
            raise ApiError(f'You have {active} jobs queued or running, the most this server allows '
                           f'(QUERYAPIGATE_JOB_MAX_QUEUED={limit}) - wait for one to finish, or cancel one', 429,
                           code='too_many_jobs', retry_after=RETRY_AFTER * 5)
        conn.execute('INSERT INTO jobs (id, workspace, caller, status, query_name, created_at, details_json) '
                     "VALUES (?, ?, ?, 'queued', ?, ?, ?)",
                     (job_id, workspace, caller, query_name, now, json.dumps(details, default=str)))
    g.job_submitted = job_id  # counted as a call (app.decorate())
    wake()
    row = _load(job_id)
    response = jsonify(_with_offsets(_view(row, own=True)))
    response.status_code = 202
    response.headers['Location'] = f'{request.script_root}/api/v1/jobs/{job_id}'
    response.headers['Preference-Applied'] = 'respond-async'
    response.headers['Retry-After'] = str(RETRY_AFTER)
    return response


def _with_offsets(view):
    from .v1 import _with_offsets as convert
    return convert(view)


def _load(job_id, workspace=None):
    if workspace is None:
        return db.connection().execute(f'SELECT {_COLUMNS} FROM jobs WHERE id = ?', (job_id,)).fetchone()
    return db.connection().execute(f'SELECT {_COLUMNS} FROM jobs WHERE id = ? AND workspace = ?',
                                   (job_id, workspace)).fetchone()


_COLUMNS = ('id, workspace, caller, status, query_name, created_at, started_at, finished_at, lease_until, attempts, '
            'cancel_requested, details_json, result_expires_at')


# ---- running ----

def wake():
    """A job was queued here: a runner looks now rather than at its next poll."""
    _wake.set()


def _claim(me):
    """The oldest queued job, now this process's to run (its row), or None."""
    now = time.time()
    with db.transaction() as conn:
        row = conn.execute(f"SELECT {_COLUMNS} FROM jobs WHERE status = 'queued' ORDER BY created_at, id LIMIT 1"
                           ).fetchone()
        if row is None:
            return None
        details = json.loads(row['details_json'])
        details['instance'] = me
        conn.execute("UPDATE jobs SET status = 'running', started_at = ?, lease_until = ?, attempts = attempts + 1, "
                     "details_json = ? WHERE id = ? AND status = 'queued'",
                     (_now(), now + LEASE_SECONDS, json.dumps(details, default=str), row['id']))
    return _load(row['id'])


def _finish(row, status, details, result=None, event=True):
    """Record how ``row``'s job ended - unless it isn't running any more (cancelled while queued, taken over) - and say
    so on the event log."""
    expires = time.time() + config.job_retention_hours() * 3600 if result is not None else None
    with db.transaction() as conn:
        changed = conn.execute(
            'UPDATE jobs SET status = ?, finished_at = ?, lease_until = NULL, details_json = ?, result = ?, '
            "result_expires_at = ? WHERE id = ? AND status = 'running'",
            (status, _now(), json.dumps(details, default=str), result, expires, row['id'])).rowcount
    if changed and event:
        _event(_load(row['id']))
    return changed


def _event(row):
    """The `job.finished` event for ``row``: its id, status, query, rows and where its result is - never rows."""
    from . import events, history
    details = json.loads(row['details_json'])
    call = details.get('call', {})
    occurred_at = row['finished_at'] or _now()
    payload = {'type': FINISHED, 'source': 'job', 'occurred_at': occurred_at,
               'kind': 'saved' if call.get('kind') == 'saved' else 'adhoc', 'query': row['query_name'],
               'version': call.get('version'), 'connection_name': call.get('connection'), 'job': row['id'],
               'status': row['status'], 'rows': details.get('rows'),
               'result_url': (f'{_base(row["workspace"])}/api/v1/jobs/{row["id"]}/result'
                              if row['status'] == 'succeeded' else None)}
    if details.get('error'):
        payload['error'] = details['error']
    columns = (FINISHED, 'job', occurred_at, row['caller'], call.get('connection'), row['query_name'],
               events.status_of(payload), json.dumps(payload, default=str), row['workspace'])
    history.record_event(columns, row['workspace'])


def _replay(flask_app, row, permission):
    """A request context in which the job's call runs as it would have: its path, arguments and body, as its caller,
    with transport `job`. A read is streamed (JSON as NDJSON, joined into an array as it's stored); a write pages."""
    from . import app as app_module
    details = json.loads(row['details_json'])
    call = details['call']
    args = [(name, value) for name, value in call.get('args', []) if name not in ('version', 'format', 'page_size')]
    if call['kind'] == 'saved':
        path = f'/q/{call["ref"]}'
        args.append(('version', str(call['version'])))
    else:
        path = '/execute_sql'
    if call.get('writes'):
        args += [('format', call['format']), ('page_size', str(config.max_page_size()))]
    else:
        args += [('format', 'ndjson' if call['format'] == 'json' else call['format']), ('stream', 'true')]
    ctx = flask_app.test_request_context(path, method='POST', query_string=args, json=call.get('body') or {},
                                         environ_base={'REMOTE_ADDR': details.get('client_ip') or '127.0.0.1'})
    ctx.push()
    g.request_id = app_module.new_request_id(None)
    g.permission = permission
    g.workspace = row['workspace']
    g.transport = 'job'
    g.job_outcome = {}
    return ctx


class _TooLarge(Exception):
    pass


class _Cancelled(Exception):
    pass


def _store_stream(response, as_json, cancelled, deadline):
    """The stream's body, gzipped - JSON's NDJSON lines joined into an array - checking between chunks for a cancel,
    the job's time limit and the result's size."""
    limit = config.job_result_max_bytes()
    sink = io.BytesIO()
    packed = gzip.GzipFile(fileobj=sink, mode='wb', compresslevel=6, mtime=0)
    first = True
    if as_json:
        packed.write(b'[')
    for chunk in response.response:
        if cancelled.is_set():
            raise _Cancelled()
        if time.monotonic() > deadline:
            raise ApiError('The job ran longer than QUERYAPIGATE_JOB_TIMEOUT allows', 504, code='job_timeout')
        data = chunk.encode() if isinstance(chunk, str) else bytes(chunk)
        if as_json:
            data = (b'' if first else b',') + data.rstrip(b'\n')
            first = False
        packed.write(data)
        if sink.tell() > limit:
            raise _TooLarge()
    if as_json:
        packed.write(b']\n')
    packed.close()
    if sink.tell() > limit:
        raise _TooLarge()
    return sink.getvalue()


def _kept_headers(response):
    return [[name, response.headers[name]] for name in ('Content-Type', 'Content-Disposition')
            if name in response.headers]


def _version_uuid(workspace, call):
    """The uuid of the version a job names as it is now, or None: a query deleted and made again under the same name
    has another version 1, which isn't what the caller asked for."""
    with scope.using(workspace):
        try:
            versions = store.load_versions(store.resolve_saved_file(call['ref']), with_history=False)
        except ApiError:
            return None
        return (versions.get(str(call['version'])) or {}).get('uuid')


def run(flask_app, row):
    """Run one claimed job to its end: succeeded, failed or cancelled."""
    from . import app as app_module
    details = json.loads(row['details_json'])
    call = details['call']
    cancelled = threading.Event()
    with _running_lock:
        _running[row['id']] = cancelled
    try:
        with flask_app.app_context():
            permission = resolve(details.get('identity', {}), row['workspace'], details.get('client_ip'))
            if permission is None:
                details['error'] = {'error': 'The caller that submitted this job can no longer run it - its key or '
                                             'role was revoked, deactivated or expired', 'code': 'unauthorized'}
                _finish(row, 'failed', details)
                return
            if row['cancel_requested']:
                _finish(row, 'cancelled', details)
                return
            if call.get('uuid') is not None and _version_uuid(row['workspace'], call) != call['uuid']:
                details['error'] = {'error': 'The query this job was sent for was deleted while it waited',
                                    'code': 'query_not_found'}
                _finish(row, 'failed', details)
                return
            ctx = _replay(flask_app, row, permission)
            response = None
            try:
                deadline = time.monotonic() + config.job_timeout() + 5
                view = (app_module.run_named_query if call['kind'] == 'saved'
                        else app_module.execute_sql_endpoint)
                response = view(call['ref']) if call['kind'] == 'saved' else view()
                headers = _kept_headers(response)
                if call.get('writes') or not response.is_streamed:
                    body = response.get_data()
                    details['rows'] = int(response.headers.get('X-Row-Count') or 0)
                    from . import quotas
                    quotas.count_rows(permission, details['rows'])  # a page's rows; a stream counts its own
                    result = gzip.compress(body, 6, mtime=0)
                    if len(result) > config.job_result_max_bytes():
                        raise _TooLarge()
                else:
                    result = _store_stream(response, call['format'] == 'json', cancelled, deadline)
                    details['rows'] = g.job_outcome.get('rows')
                if call['format'] == 'json':
                    headers = [['Content-Type', 'application/json']]
                details['headers'] = headers
                details['result_bytes'] = len(result)
                _finish(row, 'succeeded', details, result=result)
            except _Cancelled:
                details['rows'] = None
                _finish(row, 'cancelled', details)
            except _TooLarge:
                details['error'] = {
                    'error': f'The result is larger than this server keeps for a job (QUERYAPIGATE_JOB_RESULT_MAX_BYTES'
                             f'={config.job_result_max_bytes()} bytes, compressed) - deliver it with an export to a '
                             'destination instead', 'code': 'job_result_too_large'}
                _finish(row, 'failed', details)
            except ApiError as error:
                details['error'] = _error_of(error, call, permission)
                _finish(row, 'failed', details)
            finally:
                if response is not None:
                    response.close()  # the rows' close(): ends the statement, frees the connection and the slot
                ctx.pop()
    except Exception:  # noqa: BLE001 - a runner thread outlives any one job
        log.exception('Job %s failed', row['id'])
        details['error'] = {'error': 'An error occurred', 'code': 'internal_error'}
        try:
            _finish(row, 'failed', details)
        except Exception:  # noqa: BLE001 - the store itself: its lease lapses, and the sweep settles it
            log.exception('Could not record how job %s ended', row['id'])
    finally:
        with _running_lock:
            _running.pop(row['id'], None)


def _error_of(error, call, permission):
    """What a failed job says of its error: the message and code - and the database's own text (`detail`) only where a
    synchronous call would show it: ad-hoc SQL, the caller's own, and nothing masked (app.handle_api_error())."""
    said = {'error': error.message, 'code': error.code}
    detail = error.extra.get('detail')
    if detail and call['kind'] == 'adhoc' and not getattr(permission, 'mask', None):
        said['detail'] = detail
    return said


def run_next(flask_app, me=None):
    """Claim and run the oldest queued job; whether there was one."""
    from . import instances
    row = _claim(me or instances.instance_id())
    if row is None:
        return False
    run(flask_app, row)
    return True


def renew():
    """Extend the leases of the jobs this process runs, and pass on any cancel asked for since - on any instance."""
    with _running_lock:
        running = dict(_running)
    if not running:
        return
    ids = list(running)
    marks = ', '.join('?' * len(ids))
    with db.transaction() as conn:
        conn.execute(f"UPDATE jobs SET lease_until = ? WHERE status = 'running' AND id IN ({marks})",
                     (time.time() + LEASE_SECONDS, *ids))
        asked = [r['id'] for r in conn.execute(f'SELECT id FROM jobs WHERE cancel_requested = 1 AND id IN ({marks})',
                                               tuple(ids)).fetchall()]
    for job_id in asked:
        running[job_id].set()


def sweep(now=None):
    """Settle jobs whose runner stopped (a lapsed lease), forget results past retention and records past RECORD_DAYS."""
    now = time.time() if now is None else now
    lapsed = db.connection().execute(
        f"SELECT {_COLUMNS} FROM jobs WHERE status = 'running' AND lease_until < ?", (now,)).fetchall()
    for row in lapsed:
        details = json.loads(row['details_json'])
        if details.get('call', {}).get('writes') or row['attempts'] >= MAX_ATTEMPTS:
            details['error'] = {'error': 'The job was interrupted - the process running it stopped. '
                                         + ('A write may have run before it did: check before sending it again.'
                                            if details.get('call', {}).get('writes') else 'It was tried twice.'),
                                'code': 'job_interrupted'}
            with db.transaction() as conn:
                changed = conn.execute(
                    "UPDATE jobs SET status = 'failed', finished_at = ?, lease_until = NULL, details_json = ? "
                    "WHERE id = ? AND status = 'running' AND lease_until < ?",
                    (_now(), json.dumps(details, default=str), row['id'], now)).rowcount
            if changed:
                _event(_load(row['id']))
        else:
            with db.transaction() as conn:
                conn.execute("UPDATE jobs SET status = 'queued', lease_until = NULL "
                             "WHERE id = ? AND status = 'running' AND lease_until < ?", (row['id'], now))
    cutoff = (datetime.fromtimestamp(now) - timedelta(days=RECORD_DAYS)).strftime('%Y-%m-%d %H:%M:%S')
    with db.transaction() as conn:
        conn.execute('UPDATE jobs SET result = NULL WHERE result IS NOT NULL AND result_expires_at < ?', (now,))
        conn.execute('DELETE FROM jobs WHERE finished_at IS NOT NULL AND finished_at < ?', (cutoff,))
    return len(lapsed)


def _runner(flask_app):
    while True:
        try:
            if run_next(flask_app):
                continue
        except Exception:  # noqa: BLE001 - the store unavailable: try again at the next poll
            log.exception('Async jobs: could not take a job from the queue')
        _wake.wait(POLL_SECONDS)
        _wake.clear()


def _renewer():
    swept = 0.0
    while True:
        time.sleep(RENEW_EVERY)
        try:
            renew()
            if time.monotonic() - swept > SWEEP_EVERY:
                swept = time.monotonic()
                sweep()
        except Exception:  # noqa: BLE001
            log.exception('Async jobs: could not renew leases or sweep')


def release():
    """At a clean exit: the leases of jobs still running here end now, so the sweep - here or on another instance -
    settles them at once rather than when they'd have lapsed."""
    with _running_lock:
        ids = list(_running)
    if not ids:
        return
    try:
        with db.transaction() as conn:
            marks = ', '.join('?' * len(ids))
            conn.execute(f"UPDATE jobs SET lease_until = 0 WHERE status = 'running' AND id IN ({marks})", tuple(ids))
    except Exception:  # noqa: BLE001 - at exit the store may be gone: the leases lapse by themselves
        pass


def start(flask_app):
    """The runner threads and the renewer, once per process, when jobs are on."""
    if not AUTO_START or not config.jobs() or _started['pid'] == os.getpid():
        return
    _started['pid'] = os.getpid()
    import atexit
    atexit.register(release)
    for number in range(config.job_workers()):
        threading.Thread(target=_runner, args=(flask_app,), name=f'queryapigate-job-{number}', daemon=True).start()
    threading.Thread(target=_renewer, name='queryapigate-job-leases', daemon=True).start()


# ---- the job resource ----

def _visible(job_id, for_cancel=False):
    """(row, own) for a job the caller may see - their own, or any in the workspace for an administrator with
    `jobs.read` (`jobs.cancel` to cancel) - else 404 job_not_found, as for one that never existed."""
    row = _load(job_id, scope.current()) if isinstance(job_id, str) and job_id.startswith('job_') else None
    if row is not None:
        own = _same_owner(json.loads(row['details_json']).get('identity', {}), g.permission)
        if own or adminroles.allows(g.permission, 'jobs.cancel' if for_cancel else 'jobs.read'):
            return row, own
    raise ApiError(f"No job '{job_id}'", 404, code='job_not_found')


def _jobs_on():
    if not config.jobs():
        raise ApiError('Async jobs are off on this server (QUERYAPIGATE_JOBS)', 404, code='jobs_disabled')


@bp.route('/<job_id>', methods=['GET'])
def get_job(job_id):
    _jobs_on()
    row, own = _visible(job_id)
    response = jsonify(_with_offsets(_view(row, own)))
    if row['status'] in ACTIVE:
        response.headers['Retry-After'] = str(RETRY_AFTER)
    return response


@bp.route('/<job_id>/result', methods=['GET'])
def get_job_result(job_id):
    """The result, as the synchronous call would have sent it - its owner's alone. Sent compressed as stored to a
    client that accepts gzip, else decompressed as it's sent."""
    from . import compression
    _jobs_on()
    row, own = _visible(job_id)
    if not own:
        raise ApiError(f"No job '{job_id}'", 404, code='job_not_found')
    if row['status'] != 'succeeded':
        raise ApiError(f"Job '{job_id}' is {row['status']}: it has no result", 409, code='job_not_succeeded',
                       job_status=row['status'])
    stored = db.connection().execute('SELECT result FROM jobs WHERE id = ?', (job_id,)).fetchone()['result']
    if stored is None:
        raise ApiError(f"Job '{job_id}''s result was kept {config.job_retention_hours()} hours and is gone - run it "
                       'again', 410, code='job_result_expired')
    stored = bytes(stored)
    details = json.loads(row['details_json'])
    if compression.accepts_gzip(request.headers.get('Accept-Encoding')):
        response = Response(stored)
        response.headers['Content-Encoding'] = 'gzip'
    else:
        def unpacked():
            with gzip.GzipFile(fileobj=io.BytesIO(stored)) as packed:
                while True:
                    chunk = packed.read(_CHUNK)
                    if not chunk:
                        return
                    yield chunk
        response = Response(unpacked())
    for name, value in details.get('headers', []):
        response.headers[name] = value
    response.headers['Vary'] = 'Accept-Encoding'
    response.headers['X-Row-Count'] = str(details.get('rows') or 0)
    return response


@bp.route('/<job_id>', methods=['DELETE'])
def cancel_job(job_id):
    """Cancel: a queued job never runs; a running one stops at its next row (renew())."""
    _jobs_on()
    row, own = _visible(job_id, for_cancel=True)
    if row['status'] not in ACTIVE:
        raise ApiError(f"Job '{job_id}' already {row['status']}", 409, code='job_finished', job_status=row['status'])
    with db.transaction() as conn:
        conn.execute("UPDATE jobs SET status = 'cancelled', finished_at = ? WHERE id = ? AND status = 'queued'",
                     (_now(), job_id))
        conn.execute('UPDATE jobs SET cancel_requested = 1 WHERE id = ?', (job_id,))
    row = _load(job_id)
    if row['status'] == 'cancelled':
        _event(row)
    else:
        with _running_lock:
            here = _running.get(job_id)
        if here is not None:
            here.set()
    if not own:  # another caller's: an administrator's act, audited
        from .app import caller_key_name
        store.record_audit(caller_key_name(), 'cancel_job', job_id,
                           {'caller': row['caller'], 'query': row['query_name']})
    response = jsonify(_with_offsets(_view(row, own)))
    response.status_code = 202 if row['status'] == 'running' else 200
    return response


@bp.route('', methods=['GET'])
def list_jobs():
    """The caller's jobs - or, for an administrator with `jobs.read`, every job of the workspace (`?mine=true` for
    their own) - newest first, `limit` at a time, `cursor` from the last page's `next_cursor`; `status` and `query`
    filter."""
    _jobs_on()
    from .app import get_int
    status, query = request.args.get('status'), request.args.get('query')
    if status is not None and status not in STATUSES:
        raise ApiError(f"status must be one of {', '.join(STATUSES)}", code='invalid_request')
    limit = get_int(request.args.get('limit'), 'limit', 'invalid_request') or _LIST_LIMIT
    if not 1 <= limit <= _LIST_MAX:
        raise ApiError(f'limit must be 1 to {_LIST_MAX}', code='invalid_request')
    everyone = (adminroles.allows(g.permission, 'jobs.read')
                and (request.args.get('mine') or '').lower() not in ('1', 'true', 'yes'))
    from .app import caller_key_name
    where, params = ['workspace = ?'], [scope.current()]
    if not everyone:
        where.append('caller = ?')
        params.append(caller_key_name())
    if status:
        where.append('status = ?')
        params.append(status)
    if query:
        where.append('query_name = ?')
        params.append(query)
    cursor = request.args.get('cursor')
    if cursor:
        try:
            created_at, after_id = json.loads(base64.urlsafe_b64decode(cursor.encode()))
        except (ValueError, TypeError):
            raise ApiError('cursor is not one this server gave', code='invalid_paging') from None
        where.append('(created_at < ? OR (created_at = ? AND id < ?))')
        params += [created_at, created_at, after_id]
    rows = db.connection().execute(
        f'SELECT {_COLUMNS} FROM jobs WHERE {" AND ".join(where)} ORDER BY created_at DESC, id DESC LIMIT ?',
        (*params, limit + 1)).fetchall()
    more = len(rows) > limit
    rows = rows[:limit]
    jobs = []
    for row in rows:
        own = _same_owner(json.loads(row['details_json']).get('identity', {}), g.permission)
        if own or everyone:
            jobs.append(_view(row, own))
    next_cursor = base64.urlsafe_b64encode(
        json.dumps([rows[-1]['created_at'], rows[-1]['id']]).encode()).decode() if more else None
    return jsonify(_with_offsets({'items': jobs, 'next_cursor': next_cursor}))


# ---- erasure, metrics ----

def forget(caller, workspace=None):
    """Delete ``caller``'s jobs - and their parameters and results - in ``workspace`` (every one when None): part of
    `history forget` (ADR 0016). Returns how many."""
    with db.transaction() as conn:
        if workspace is None:
            return conn.execute('DELETE FROM jobs WHERE caller = ?', (caller,)).rowcount
        return conn.execute('DELETE FROM jobs WHERE caller = ? AND workspace = ?', (caller, workspace)).rowcount


def end_for_key(conn, workspace, name):
    """A deleted key's jobs go with it, in the deleting transaction: one waiting never runs, one running is asked to
    stop, and the rest - their parameters and results - are deleted. A key made later with the name, even in the same
    second (the created_at a job tells its key by), finds none of them (review of 2026-12-11). An administrator never
    has a key's name (admins.refuse_taken_name()), so `caller` is the key's alone."""
    conn.execute("UPDATE jobs SET cancel_requested = 1 WHERE workspace = ? AND caller = ? AND status = 'running'",
                 (workspace, name))
    conn.execute("DELETE FROM jobs WHERE workspace = ? AND caller = ? AND status != 'running'", (workspace, name))


def count(caller):
    """How many jobs ``caller`` has, in every workspace - what forget() would delete."""
    return db.connection().execute('SELECT COUNT(*) FROM jobs WHERE caller = ?', (caller,)).fetchone()[0]


def metrics_lines():
    """The queue's depth by status and its oldest queued job's age, for /metrics - when jobs are on."""
    if not config.jobs():
        return []
    try:
        counts = dict(db.connection().execute(
            "SELECT status, COUNT(*) FROM jobs WHERE status IN ('queued', 'running') GROUP BY status").fetchall())
        oldest = db.connection().execute("SELECT MIN(created_at) FROM jobs WHERE status = 'queued'").fetchone()[0]
    except Exception:  # noqa: BLE001 - /metrics answers without them
        return []
    age = 0.0
    if oldest:
        age = max(0.0, (datetime.now() - datetime.strptime(oldest, '%Y-%m-%d %H:%M:%S')).total_seconds())
    lines = ['# HELP queryapigate_jobs Async jobs queued or running, on every instance sharing the store.',
             '# TYPE queryapigate_jobs gauge']
    lines += [f'queryapigate_jobs{{status="{status}"}} {counts.get(status, 0)}' for status in ACTIVE]
    lines += ['# HELP queryapigate_jobs_oldest_queued_seconds How long the oldest queued job has waited.',
              '# TYPE queryapigate_jobs_oldest_queued_seconds gauge', f'queryapigate_jobs_oldest_queued_seconds {age}']
    with _running_lock:
        here = len(_running)
    lines += ['# HELP queryapigate_jobs_running_here Async jobs this process is running.',
              '# TYPE queryapigate_jobs_running_here gauge', f'queryapigate_jobs_running_here {here}']
    return lines
