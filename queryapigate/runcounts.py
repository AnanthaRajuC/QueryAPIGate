"""Every run of a saved query, counted by the hour (query_run_hours, schema 22): what a query's figures in the Console
are read from - its total, success rate, durations and runs per day.

History can't answer those. By default it keeps each version's newest 50 runs (QUERYAPIGATE_HISTORY_LIMIT), and with
QUERYAPIGATE_HISTORY_SAMPLE_RATE it keeps every failure but only some of the successes, so a total read from it stops
at 50 and a success rate read from it is too low. These counts take every run, sampled out or not, from Python and
from a data plane alike - whether history is in this store or in a run store (ADR 0029).

Counted in memory as runs finish and added to the store in the history writer's batches, as usage quotas are
(quotas.py): one upsert per query, version and hour per batch, never one per run. A batch that can't be written is
put back for the next one. Each process counts its own runs; on PostgreSQL every instance adds to the same rows.
"""
import threading
from datetime import datetime, timedelta

from . import config, db

KEEP_DAYS = 400  # as the run store's run_hours keeps its rollups
HOUR_FORMAT = '%Y-%m-%d %H'

_lock = threading.Lock()
_writing = threading.RLock()
# (target, workspace, query, version, hour) -> [runs, errors, timed, duration_ms, max_duration_ms, counted, rows, last]
_pending: dict[tuple, list] = {}


def _hour(executed_at):
    """'YYYY-MM-DD HH' of a run's executed_at - the server's local time, written with a space or (RFC 3339) a T."""
    text = str(executed_at or '')
    if len(text) < 13:
        text = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    return f'{text[:10]} {text[11:13]}', text[:19].replace('T', ' ')


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 else None


def add(workspace, name, version, executed_at, status, duration_ms, rows, target=None):
    """Count one run of saved query ``name`` at ``version``. Never raises, never touches the store (but with a
    flush interval of 0, when it's written now)."""
    _count(workspace, name, version, executed_at, status, duration_ms, rows, target)
    _ensure_written()


def _count(workspace, name, version, executed_at, status, duration_ms, rows, target):
    if name is None or version is None:
        return
    hour, at = _hour(executed_at)
    duration, count = _number(duration_ms), _number(rows)
    failed = status == 'error'
    key = (target or db.current_target(), workspace, name, int(version), hour)
    with _lock:
        counts = _pending.get(key)
        if counts is None:
            counts = _pending[key] = [0, 0, 0, 0.0, 0.0, 0, 0, at]
        counts[0] += 1
        if failed:
            counts[1] += 1
        if duration is not None:
            counts[2] += 1
            counts[3] += duration
            if duration > counts[4]:
                counts[4] = duration
        if not failed and count is not None:
            counts[5] += 1
            counts[6] += int(count)
        if at > counts[7]:
            counts[7] = at


def add_entry(workspace, name, version, entry, target=None):
    """add() for a run's history entry, as run_saved() records it."""
    add(workspace, name, version, entry.get('executed_at'), entry.get('status'), entry.get('duration_ms'),
        entry.get('rows'), target)


def add_reported(workspace, runs, target=None):
    """add() for the runs a data plane reports (ADR 0028): their timings and rows are fields of their own, so no
    entry is decoded. Added up here first, by query, version and hour, then into the counts under one lock - at a
    data plane's rates, a batch is thousands of runs of a few queries."""
    batch: dict = {}
    for run in runs:
        name, version, at = run.get('query'), run.get('version'), run.get('executed_at')
        if name is None or version is None or not isinstance(at, str) or len(at) < 13:
            continue
        counts = batch.get((name, version, at[:13]))
        if counts is None:
            counts = batch[(name, version, at[:13])] = [0, 0, 0, 0.0, 0.0, 0, 0, at]
        counts[0] += 1
        failed = run.get('status') == 'error'
        if failed:
            counts[1] += 1
        seconds = run.get('query_seconds')
        if type(seconds) in (int, float) and seconds >= 0:
            counts[2] += 1
            counts[3] += seconds * 1000
            if seconds * 1000 > counts[4]:
                counts[4] = seconds * 1000
        rows = run.get('rows')
        if not failed and type(rows) is int and rows >= 0:
            counts[5] += 1
            counts[6] += rows
        if at > counts[7]:
            counts[7] = at
    if not batch:
        return
    target = target or db.current_target()
    with _lock:
        for (name, version, _prefix), counts in batch.items():
            hour, last = _hour(counts[7])
            _merge((target, workspace, name, int(version), hour), [*counts[:7], last])
    _ensure_written()


def _merge(key, counts):
    """Add ``counts`` to the pending ones under ``key`` - with _lock held."""
    mine = _pending.get(key)
    if mine is None:
        _pending[key] = counts
        return
    for i in (0, 1, 2, 3, 5, 6):
        mine[i] += counts[i]
    if counts[4] > mine[4]:
        mine[4] = counts[4]
    if counts[7] > mine[7]:
        mine[7] = counts[7]


def _ensure_written():
    from . import history
    if config.history_flush_interval() == 0:
        write()
    else:
        history.ensure_writer()


def _take():
    global _pending
    with _lock:
        taken, _pending = _pending, {}
    return taken


def _put_back(taken):
    with _lock:
        for key, counts in taken.items():
            _merge(key, counts)


_COLUMNS = ('workspace, query_name, version, hour, runs, errors, timed, duration_ms, max_duration_ms, counted, '
            'rows_returned, last_run')
_ON_CONFLICT = (
    'ON CONFLICT (workspace, query_name, version, hour) DO UPDATE SET '
    'runs = query_run_hours.runs + excluded.runs, errors = query_run_hours.errors + excluded.errors, '
    'timed = query_run_hours.timed + excluded.timed, '
    'duration_ms = query_run_hours.duration_ms + excluded.duration_ms, '
    'max_duration_ms = CASE WHEN excluded.max_duration_ms > query_run_hours.max_duration_ms '
    'THEN excluded.max_duration_ms ELSE query_run_hours.max_duration_ms END, '
    'counted = query_run_hours.counted + excluded.counted, '
    'rows_returned = query_run_hours.rows_returned + excluded.rows_returned, '
    'last_run = CASE WHEN excluded.last_run > query_run_hours.last_run '
    'THEN excluded.last_run ELSE query_run_hours.last_run END')
_UPSERT = (f'INSERT INTO query_run_hours ({_COLUMNS}) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? '
           'WHERE EXISTS (SELECT 1 FROM saved_query_versions WHERE workspace = ? AND query_name = ? AND version = ?) '
           + _ON_CONFLICT)
# SQLite: the batch is staged in this connection's TEMP table, which takes no lock on the store, then added in one
# statement outside a transaction - holding the store's write lock only inside that one sqlite3_step(), without the
# GIL (history._SQLITE_BATCH says why). Staged rather than sent as JSON: SQLite's JSON and text-to-REAL conversions
# can be one bit off, and duration_ms is a REAL.
_SQLITE_STAGE = (
    'CREATE TEMP TABLE IF NOT EXISTS qag_run_hours_batch (workspace TEXT, query_name TEXT, version INTEGER, hour TEXT, '
    'runs INTEGER, errors INTEGER, timed INTEGER, duration_ms REAL, max_duration_ms REAL, counted INTEGER, '
    'rows_returned INTEGER, last_run TEXT)')
_SQLITE_UPSERT = (
    f'INSERT INTO query_run_hours ({_COLUMNS}) SELECT {_COLUMNS} FROM temp.qag_run_hours_batch AS b '
    'WHERE EXISTS (SELECT 1 FROM saved_query_versions AS v WHERE v.workspace = b.workspace '
    'AND v.query_name = b.query_name AND v.version = b.version) ' + _ON_CONFLICT)


def write():
    """Add what's been counted to the store(s) it was counted against - the history writer's batch calls this (and
    tests). A batch that can't be written is put back, to be written with the next. A run of a version deleted
    meanwhile isn't counted: its counts went with it."""
    import logging
    with _writing:
        taken = _take()
        if not taken:
            return
        by_target: dict = {}
        for (target, workspace, name, version, hour), counts in taken.items():
            by_target.setdefault(target, []).append((workspace, name, version, hour, *counts, workspace, name, version))
        try:
            for target, rows in by_target.items():
                rows.sort()  # one order in every instance: two upserting the same rows never wait on each other
                if target[0] == 'sqlite':
                    _write_sqlite(target, rows)
                    continue
                with db.transaction(append_only=True, target=target) as conn:
                    conn.executemany(_UPSERT, rows)
        except (OSError, *db.Error):
            logging.getLogger('queryapigate').warning('Could not count %d query-hours of runs; the next batch retries',
                                                      len(taken), exc_info=True)
            _put_back(taken)


def _write_sqlite(target, rows):
    conn = db.connection(target)
    conn.execute(_SQLITE_STAGE)
    conn.execute('DELETE FROM temp.qag_run_hours_batch')  # what a failed write left
    conn.executemany('INSERT INTO temp.qag_run_hours_batch VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
                     [row[:12] for row in rows])
    try:
        conn.execute(_SQLITE_UPSERT)
    finally:
        conn.execute('DELETE FROM temp.qag_run_hours_batch')


def sweep(now=None, target=None):
    """Delete counts older than KEEP_DAYS - the history writer's sweep calls this."""
    cutoff = ((now or datetime.now()) - timedelta(days=KEEP_DAYS)).strftime(HOUR_FORMAT)
    with db.transaction(append_only=True, target=target) as conn:
        return conn.execute('DELETE FROM query_run_hours WHERE hour < ?', (cutoff,)).rowcount


def stats(workspace, name, version=None, now=None):
    """A saved query's figures from its counts - one version's, or (``version`` None) every version's: totals, runs and
    errors per day, the last 24 hours, and the first hour counted."""
    from . import history
    history.flush()  # this process's runs so far, as history's reads do
    write()
    where, params = 'workspace = ? AND query_name = ?', [workspace, name]
    if version is not None:
        where += ' AND version = ?'
        params.append(version)
    conn = db.connection()
    total = conn.execute(
        'SELECT COALESCE(SUM(runs), 0) AS runs, COALESCE(SUM(errors), 0) AS errors, COALESCE(SUM(timed), 0) AS timed, '
        'COALESCE(SUM(duration_ms), 0) AS duration_ms, COALESCE(MAX(max_duration_ms), 0) AS max_duration_ms, '
        'COALESCE(SUM(counted), 0) AS counted, COALESCE(SUM(rows_returned), 0) AS rows_returned, '
        f'MIN(hour) AS since, MAX(last_run) AS last_run FROM query_run_hours WHERE {where}', params).fetchone()
    days = conn.execute(
        'SELECT substr(hour, 1, 10) AS day, SUM(runs) AS runs, SUM(errors) AS errors FROM query_run_hours '
        f'WHERE {where} GROUP BY substr(hour, 1, 10) ORDER BY day', params).fetchall()
    start = ((now or datetime.now()) - timedelta(hours=23)).strftime(HOUR_FORMAT)
    recent = conn.execute(
        'SELECT COALESCE(SUM(runs), 0) AS runs, COALESCE(SUM(errors), 0) AS errors FROM query_run_hours '
        f'WHERE {where} AND hour >= ?', [*params, start]).fetchone()
    runs, timed, counted = int(total['runs']), int(total['timed']), int(total['counted'])
    return {
        'query': name,
        'version': version,
        'runs': runs,
        'errors': int(total['errors']),
        'avg_duration_ms': round(total['duration_ms'] / timed, 1) if timed else None,
        'max_duration_ms': round(total['max_duration_ms'], 1) if timed else None,
        'avg_rows': round(total['rows_returned'] / counted, 1) if counted else None,
        'since': f"{total['since']}:00:00" if total['since'] else None,
        'last_run_at': total['last_run'],
        'days': [{'date': row['day'], 'runs': int(row['runs']), 'errors': int(row['errors'])} for row in days],
        'last_24_hours': {'runs': int(recent['runs']), 'errors': int(recent['errors'])},
        'keep_days': KEEP_DAYS,
    }


def pending_count():
    with _lock:
        return sum(counts[0] for counts in _pending.values())
