"""Every run of a saved query, counted by the hour (query_run_hours, schema 22): what a query's figures in the Console
are read from - its total, success rate, durations and runs per day.

History can't answer those. By default it keeps each version's newest 50 runs (QUERYAPIGATE_HISTORY_LIMIT), and with
QUERYAPIGATE_HISTORY_SAMPLE_RATE it keeps every failure but only some of the successes, so a total read from it stops
at 50 and a success rate read from it is too low. These counts take every run, sampled out or not, from Python and
from a data plane alike - whether history is in this store or in a run store (ADR 0029).

Counted in memory as runs finish and added to the store in the history writer's batches, as usage quotas are
(quotas.py): one upsert per query, version and hour per batch, never one per run. A batch that can't be written is
put back for the next one. Each process counts its own runs; on PostgreSQL every instance adds to the same rows.

Since schema 24 two more tables are counted with them: query_run_latency, how many runs of each hour fell in each
latency bucket - what percentiles are read from - and query_caller_hours, each hour's runs by caller and by the door
they came through (REST, MCP, an export, a data plane). metrics() reads all three for the Metrics tab.
"""
import bisect
import threading
from datetime import datetime, timedelta

from . import config, db

KEEP_DAYS = 400  # as the run store's run_hours keeps its rollups
HOUR_FORMAT = '%Y-%m-%d %H'

# The latency buckets query_run_latency counts runs in (schema 24), in ms: ten a decade from 0.1 ms to 80 s, then five
# more to ten minutes. Bucket i holds runs that took more than LATENCY_EDGES_MS[i - 1] and at most LATENCY_EDGES_MS[i];
# bucket len(LATENCY_EDGES_MS), anything slower. Up to 80 s a percentile read from them is within a quarter of its
# value. Stored by index, so these never change: a new edge would be a new table.
LATENCY_EDGES_MS = tuple(round(step * 10 ** power, 4) for power in range(-1, 5)
                         for step in (1, 1.25, 1.5, 2, 2.5, 3, 4, 5, 6, 8)) + (100_000, 150_000, 200_000, 300_000,
                                                                                600_000)
SOURCES = ('rest', 'mcp', 'export', 'dataplane')  # the door a run came through, as query_caller_hours keeps it

_lock = threading.Lock()
_writing = threading.RLock()
# (target, workspace, query, version, hour) -> [runs, errors, timed, duration_ms, max_duration_ms, counted, rows, last]
_pending: dict[tuple, list] = {}
# (target, workspace, query, version, hour) -> {bucket: runs}
_latency: dict[tuple, dict] = {}
# (target, workspace, query, version, hour, caller, source) -> [runs, errors, timed, duration_ms, counted, rows, last]
_callers: dict[tuple, list] = {}


def _hour(executed_at):
    """'YYYY-MM-DD HH' of a run's executed_at - the server's local time, written with a space or (RFC 3339) a T."""
    text = str(executed_at or '')
    if len(text) < 13:
        text = datetime.now().strftime('%Y-%m-%d %H:%M:%S')
    return f'{text[:10]} {text[11:13]}', text[:19].replace('T', ' ')


def _number(value):
    return value if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0 else None


def bucket(duration_ms):
    """The latency bucket a run that took ``duration_ms`` is counted in."""
    return bisect.bisect_left(LATENCY_EDGES_MS, duration_ms)


def _source(transport):
    return transport if transport in ('mcp', 'export') else 'rest'


def add(workspace, name, version, executed_at, status, duration_ms, rows, target=None, caller=None, source='rest'):
    """Count one run of saved query ``name`` at ``version``, by ``caller`` (a key's name, jwt:<subject>, or None)
    through ``source`` (SOURCES). Never raises, never touches the store (but with a flush interval of 0, when it's
    written now)."""
    _count(workspace, name, version, executed_at, status, duration_ms, rows, target, caller, source)
    _ensure_written()


def _count(workspace, name, version, executed_at, status, duration_ms, rows, target, caller, source):
    if name is None or version is None:
        return
    hour, at = _hour(executed_at)
    duration, count = _number(duration_ms), _number(rows)
    failed = status == 'error'
    key = (target or db.current_target(), workspace, name, int(version), hour)
    who = (*key, caller or '', source if source in SOURCES else 'rest')
    with _lock:
        counts = _pending.get(key)
        if counts is None:
            counts = _pending[key] = [0, 0, 0, 0.0, 0.0, 0, 0, at]
        mine = _callers.get(who)
        if mine is None:
            mine = _callers[who] = [0, 0, 0, 0.0, 0, 0, at]
        counts[0] += 1
        mine[0] += 1
        if failed:
            counts[1] += 1
            mine[1] += 1
        if duration is not None:
            counts[2] += 1
            counts[3] += duration
            if duration > counts[4]:
                counts[4] = duration
            mine[2] += 1
            mine[3] += duration
            buckets = _latency.get(key)
            if buckets is None:
                buckets = _latency[key] = {}
            index = bisect.bisect_left(LATENCY_EDGES_MS, duration)
            buckets[index] = buckets.get(index, 0) + 1
        if not failed and count is not None:
            counts[5] += 1
            counts[6] += int(count)
            mine[4] += 1
            mine[5] += int(count)
        if at > counts[7]:
            counts[7] = at
        if at > mine[6]:
            mine[6] = at


def add_entry(workspace, name, version, entry, target=None):
    """add() for a run's history entry, as run_saved() records it."""
    add(workspace, name, version, entry.get('executed_at'), entry.get('status'), entry.get('duration_ms'),
        entry.get('rows'), target, entry.get('key_name'), _source(entry.get('transport')))


def add_reported(workspace, runs, target=None):
    """add() for the runs a data plane reports (ADR 0028): their timings and rows are fields of their own, so no
    entry is decoded. Added up here first, by query, version, hour and caller - the hour's counts are those callers'
    together - then into the counts under one lock: at a data plane's rates, a batch is thousands of runs of a few
    queries by a few callers."""
    callers: dict = {}  # (query, version, 'YYYY-MM-DDTHH', caller) -> [runs, errors, timed, ms, counted, rows, last]
    slowest: dict = {}  # (query, version, 'YYYY-MM-DDTHH') -> the slowest run's ms
    latency: dict = {}  # (query, version, 'YYYY-MM-DDTHH') -> {bucket: runs}
    edges, find = LATENCY_EDGES_MS, bisect.bisect_left
    for run in runs:
        name, version, at = run.get('query'), run.get('version'), run.get('executed_at')
        if name is None or version is None or not isinstance(at, str) or len(at) < 13:
            continue
        hour = at[:13]
        who = (name, version, hour, run.get('key') or '')
        mine = callers.get(who)
        if mine is None:
            mine = callers[who] = [0, 0, 0, 0.0, 0, 0, at]
        mine[0] += 1
        failed = run.get('status') == 'error'
        if failed:
            mine[1] += 1
        seconds = run.get('query_seconds')
        if type(seconds) in (int, float) and seconds >= 0:
            ms = seconds * 1000
            mine[2] += 1
            mine[3] += ms
            prefix = (name, version, hour)
            buckets = latency.get(prefix)
            if buckets is None:
                buckets = latency[prefix] = {}
                slowest[prefix] = ms
            elif ms > slowest[prefix]:
                slowest[prefix] = ms
            index = find(edges, ms)
            buckets[index] = buckets.get(index, 0) + 1
        rows = run.get('rows')
        if not failed and type(rows) is int and rows >= 0:
            mine[4] += 1
            mine[5] += rows
        if at > mine[6]:
            mine[6] = at
    if not callers:
        return
    target = target or db.current_target()
    with _lock:
        for (name, version, _, caller), mine in callers.items():
            hour, mine[6] = _hour(mine[6])
            key = (target, workspace, name, int(version), hour)
            _merge(key, [*mine[:4], 0.0, *mine[4:]])
            _merge_caller((*key, caller, 'dataplane'), mine)
        for prefix, buckets in latency.items():
            name, version, hour = prefix
            key = (target, workspace, name, int(version), _hour(hour)[0])
            _merge_latency(key, buckets)
            _merge(key, [0, 0, 0, 0.0, slowest[prefix], 0, 0, ''])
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


def _merge_latency(key, buckets):
    """Add ``buckets`` to the pending ones under ``key`` - with _lock held."""
    mine = _latency.get(key)
    if mine is None:
        _latency[key] = dict(buckets)
        return
    for index, runs in buckets.items():
        mine[index] = mine.get(index, 0) + runs


def _merge_caller(key, counts):
    """Add ``counts`` to the pending caller counts under ``key`` - with _lock held."""
    mine = _callers.get(key)
    if mine is None:
        _callers[key] = counts
        return
    for i in range(6):
        mine[i] += counts[i]
    if counts[6] > mine[6]:
        mine[6] = counts[6]


def _ensure_written():
    from . import history
    if config.history_flush_interval() == 0:
        write()
    else:
        history.ensure_writer()


def _take():
    global _pending, _latency, _callers
    with _lock:
        taken = (_pending, _latency, _callers)
        _pending, _latency, _callers = {}, {}, {}
    return taken


def _put_back(hours, latency, callers):
    with _lock:
        for key, counts in hours.items():
            _merge(key, counts)
        for key, buckets in latency.items():
            _merge_latency(key, buckets)
        for key, counts in callers.items():
            _merge_caller(key, counts)


_VERSION_EXISTS = ('WHERE EXISTS (SELECT 1 FROM saved_query_versions WHERE workspace = ? AND query_name = ? '
                   'AND version = ?) ')
_STAGED_VERSION_EXISTS = ('WHERE EXISTS (SELECT 1 FROM saved_query_versions AS v WHERE v.workspace = b.workspace '
                          'AND v.query_name = b.query_name AND v.version = b.version) ')


class _Table:
    """One rollup table as write() adds a batch to it: its columns, how a row adds to one already there, and the
    TEMP table SQLite stages a batch in."""

    def __init__(self, name, columns, types, key, on_conflict):
        self.name, self.columns = name, columns
        self.width = len(columns.split(', '))
        placeholders = ', '.join('?' * self.width)
        conflict = f'ON CONFLICT ({key}) DO UPDATE SET {on_conflict}'
        self.upsert = f'INSERT INTO {name} ({columns}) SELECT {placeholders} {_VERSION_EXISTS}{conflict}'
        self.stage_name = f'qag_{name}_batch'
        self.stage = f'CREATE TEMP TABLE IF NOT EXISTS {self.stage_name} ({types})'
        self.staged_upsert = (f'INSERT INTO {name} ({columns}) SELECT {columns} FROM temp.{self.stage_name} AS b '
                              f'{_STAGED_VERSION_EXISTS}{conflict}')
        self.insert_staged = f'INSERT INTO temp.{self.stage_name} VALUES ({placeholders})'


def _added(table, *columns):
    return ', '.join(f'{c} = {table}.{c} + excluded.{c}' for c in columns)


def _latest(table, column):
    return f'{column} = CASE WHEN excluded.{column} > {table}.{column} THEN excluded.{column} ELSE {table}.{column} END'


_HOURS = _Table(
    'query_run_hours',
    'workspace, query_name, version, hour, runs, errors, timed, duration_ms, max_duration_ms, counted, rows_returned, '
    'last_run',
    'workspace TEXT, query_name TEXT, version INTEGER, hour TEXT, runs INTEGER, errors INTEGER, timed INTEGER, '
    'duration_ms REAL, max_duration_ms REAL, counted INTEGER, rows_returned INTEGER, last_run TEXT',
    'workspace, query_name, version, hour',
    f"{_added('query_run_hours', 'runs', 'errors', 'timed', 'duration_ms')}, "
    f"{_latest('query_run_hours', 'max_duration_ms')}, {_added('query_run_hours', 'counted', 'rows_returned')}, "
    f"{_latest('query_run_hours', 'last_run')}")
_LATENCY = _Table(
    'query_run_latency', 'workspace, query_name, version, hour, bucket, runs',
    'workspace TEXT, query_name TEXT, version INTEGER, hour TEXT, bucket INTEGER, runs INTEGER',
    'workspace, query_name, version, hour, bucket', _added('query_run_latency', 'runs'))
_CALLERS = _Table(
    'query_caller_hours',
    'workspace, query_name, version, hour, caller, source, runs, errors, timed, duration_ms, counted, rows_returned, '
    'last_run',
    'workspace TEXT, query_name TEXT, version INTEGER, hour TEXT, caller TEXT, source TEXT, runs INTEGER, '
    'errors INTEGER, timed INTEGER, duration_ms REAL, counted INTEGER, rows_returned INTEGER, last_run TEXT',
    'workspace, query_name, version, hour, caller, source',
    f"{_added('query_caller_hours', 'runs', 'errors', 'timed', 'duration_ms', 'counted', 'rows_returned')}, "
    f"{_latest('query_caller_hours', 'last_run')}")
_TABLES = (_HOURS, _LATENCY, _CALLERS)  # in the order _take() returns their counts
# SQLite: a batch is staged in this connection's TEMP tables, which take no lock on the store, then added in one
# statement a table outside a transaction - holding the store's write lock only inside that one sqlite3_step(),
# without the GIL (history._SQLITE_BATCH says why). Staged rather than sent as JSON: SQLite's JSON and text-to-REAL
# conversions can be one bit off, and duration_ms is a REAL.


def write():
    """Add what's been counted to the store(s) it was counted against - the history writer's batch calls this (and
    tests). What can't be written is put back, to be written with the next batch. A run of a version deleted
    meanwhile isn't counted: its counts went with it."""
    import logging
    with _writing:
        taken = _take()
        if not any(taken):
            return
        # target -> one dict a table, of what's still to write there: put back if a write fails
        left: dict = {}
        for index, counts in enumerate(taken):
            for key, value in counts.items():
                left.setdefault(key[0], ({}, {}, {}))[index][key] = value
        try:
            for target, parts in list(left.items()):
                if target[0] == 'sqlite':  # a table at a time, each its own statement: what's written stays written
                    for table, part in zip(_TABLES, parts, strict=True):
                        if part:
                            _write_sqlite(target, table, _rows(table, part))
                            part.clear()
                else:
                    with db.transaction(append_only=True, target=target) as conn:
                        for table, part in zip(_TABLES, parts, strict=True):
                            if part:
                                conn.executemany(table.upsert, _rows(table, part))
                del left[target]
        except (OSError, *db.Error):
            logging.getLogger('queryapigate').warning(
                'Could not count runs of %d query-hours; the next batch retries',
                sum(len(parts[0]) or len(parts[2]) for parts in left.values()), exc_info=True)
            for parts in left.values():
                _put_back(*parts)


def _rows(table, part):
    """The rows a part of a batch adds to ``table``, sorted: one order in every instance, so two upserting the same
    rows never wait on each other."""
    rows = []
    if table is _LATENCY:
        for key, buckets in part.items():
            rows.extend((*key[1:], index, runs, *key[1:4]) for index, runs in buckets.items())
    else:
        rows.extend((*key[1:], *counts, *key[1:4]) for key, counts in part.items())
    rows.sort()
    return rows


def _write_sqlite(target, table, rows):
    conn = db.connection(target)
    conn.execute(table.stage)
    conn.execute(f'DELETE FROM temp.{table.stage_name}')  # what a failed write left
    conn.executemany(table.insert_staged, [row[:table.width] for row in rows])
    try:
        conn.execute(table.staged_upsert)
    finally:
        conn.execute(f'DELETE FROM temp.{table.stage_name}')


def sweep(now=None, target=None):
    """Delete counts older than KEEP_DAYS - the history writer's sweep calls this."""
    cutoff = ((now or datetime.now()) - timedelta(days=KEEP_DAYS)).strftime(HOUR_FORMAT)
    with db.transaction(append_only=True, target=target) as conn:
        return sum(conn.execute(f'DELETE FROM {table.name} WHERE hour < ?', (cutoff,)).rowcount for table in _TABLES)


def forget(caller, dry_run=False):
    """Delete a caller's counts, in every workspace (ADR 0016: forgetting a person) - what this process hadn't written
    yet is written first, so the answer doesn't depend on whether a background write came first. Their runs stay in
    the query's totals, which name no one. Returns how many query-hours of theirs there were."""
    with _writing:
        write()
        with db.transaction() as tx:
            if dry_run:
                return tx.execute('SELECT COUNT(*) FROM query_caller_hours WHERE caller = ?', (caller,)).fetchone()[0]
            return tx.execute('DELETE FROM query_caller_hours WHERE caller = ?', (caller,)).rowcount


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


WINDOWS = {'24h': (24, 'hour'), '7d': (168, 'hour'), '30d': (30, 'day'), '90d': (90, 'day')}
PERCENTILES = (50, 75, 90, 95, 99)
TOP_CALLERS = 20


def percentile(buckets, p, max_ms=None):
    """The ``p``th percentile of the runs counted in ``buckets`` ({bucket: runs}), in ms: found in the bucket that holds
    it and placed in it as if its runs were spread evenly - never above ``max_ms``, the slowest run counted."""
    total = sum(buckets.values())
    if not total:
        return None
    rank, seen = p / 100 * total, 0
    for index in sorted(buckets):
        runs = buckets[index]
        if runs and seen + runs >= rank:
            low = LATENCY_EDGES_MS[index - 1] if index else 0.0
            high = LATENCY_EDGES_MS[index] if index < len(LATENCY_EDGES_MS) else max(max_ms or 0, low)
            value = low + (high - low) * max(rank - seen, 0) / runs
            return round(value if max_ms is None else min(value, max_ms), 2)
        seen += runs
    return None


def span(start_text, end_text, now=None):
    """A custom range for metrics(): ``from`` and ``to`` as the Console's picker or a caller sends them - an ISO date
    and time (`2026-12-04T10:00`, `2026-12-04 10:00`, `2026-12-04`), on the server's clock unless it has an offset -
    widened to whole hours, since runs are counted by the hour: from down to its hour, to up to the next. A ``to`` past
    now stops at this hour's end. Raises ValueError, saying why, for one that can't be read, that ends before it
    starts, or that starts before the KEEP_DAYS counts are kept."""
    now = now or datetime.now()

    def parse(text, what):
        try:
            value = datetime.fromisoformat((text or '').strip())
        except ValueError:
            raise ValueError(f'{what} is a date and time, such as 2026-12-04T10:00') from None
        return value.astimezone().replace(tzinfo=None) if value.tzinfo else value

    hour = timedelta(hours=1)
    begin = parse(start_text, 'from').replace(minute=0, second=0, microsecond=0)
    end = parse(end_text, 'to')
    if end != end.replace(minute=0, second=0, microsecond=0):
        end = end.replace(minute=0, second=0, microsecond=0) + hour
    latest = now.replace(minute=0, second=0, microsecond=0) + hour
    end = min(end, latest)
    if begin >= end:
        raise ValueError('from is before to, and before now')
    if begin < latest - timedelta(days=KEEP_DAYS):
        raise ValueError(f'Runs are counted for {KEEP_DAYS} days: from is further back than that')
    return begin, end


CUSTOM_HOURLY = 168  # a custom range up to this many hours is drawn an hour a point; a longer one a day a point


def metrics(workspace, name=None, version=None, window='24h', now=None, between=None):
    """A saved query's figures over the last ``window`` (WINDOWS) - one version's, or every version's: a summary with
    its availability and latency percentiles, a series of hours (24h, 7d) or days (30d, 90d) with every slot in it, runs
    by version, by caller and by the door they came through. What a query's Metrics tab draws.

    ``between``, a (start, end) pair of whole hours from span(), is a custom range in place of the window: window
    "custom", an hour a point up to CUSTOM_HOURLY hours and a day a point past that, end not included.

    With ``name`` None, every saved query of the workspace together - what Observability's Metrics draws: the same
    figures, with runs by query (the TOP_QUERIES with the most runs, each with its own figures) in place of runs by
    version."""
    from . import history
    history.flush()
    write()
    now = now or datetime.now()
    upper = None
    if between is not None:
        begin, end = between
        hours = int((end - begin).total_seconds() // 3600)
        window, step = 'custom', 'hour' if hours <= CUSTOM_HOURLY else 'day'
        if step == 'hour':
            slots = [(begin + timedelta(hours=i)).strftime(HOUR_FORMAT) for i in range(hours)]
            slot, width = 'hour', 13
        else:
            first, last = begin.date(), (end - timedelta(hours=1)).date()
            slots = [(first + timedelta(days=i)).strftime('%Y-%m-%d') for i in range((last - first).days + 1)]
            slot, width = 'substr(hour, 1, 10)', 10
        start, upper = begin.strftime(HOUR_FORMAT), end.strftime(HOUR_FORMAT)
    else:
        hours, step = WINDOWS[window]
        if step == 'hour':
            first = now.replace(minute=0, second=0, microsecond=0) - timedelta(hours=hours - 1)
            slots = [(first + timedelta(hours=i)).strftime(HOUR_FORMAT) for i in range(hours)]
            start, slot, width = slots[0], 'hour', 13
        else:
            first = now.replace(hour=0, minute=0, second=0, microsecond=0) - timedelta(days=hours - 1)
            slots = [(first + timedelta(days=i)).strftime('%Y-%m-%d') for i in range(hours)]
            start, slot, width = f'{slots[0]} 00', 'substr(hour, 1, 10)', 10
    if name is None:
        where, params = 'workspace = ? AND hour >= ?', [workspace, start]
    else:
        where, params = 'workspace = ? AND query_name = ? AND hour >= ?', [workspace, name, start]
    if upper is not None:
        where += ' AND hour < ?'
        params.append(upper)
    if name is not None and version is not None:
        where += ' AND version = ?'
        params.append(version)
    conn = db.connection()
    series = {at: {'runs': 0, 'errors': 0, 'timed': 0, 'duration_ms': 0.0, 'max_ms': 0.0, 'counted': 0, 'rows': 0}
              for at in slots}
    by_version: dict = {}
    last_run = None
    for row in conn.execute(
            f'SELECT {slot} AS slot, version, SUM(runs) AS runs, SUM(errors) AS errors, SUM(timed) AS timed, '
            'SUM(duration_ms) AS duration_ms, MAX(max_duration_ms) AS max_ms, SUM(counted) AS counted, '
            f'SUM(rows_returned) AS rows_returned, MAX(last_run) AS last_run FROM query_run_hours WHERE {where} '
            f'GROUP BY {slot}, version', params):
        point = series.get(row['slot'][:width])
        if point is None:  # an hour ahead of this server's clock
            continue
        point['runs'] += int(row['runs'])
        point['errors'] += int(row['errors'])
        point['timed'] += int(row['timed'])
        point['duration_ms'] += float(row['duration_ms'])
        point['max_ms'] = max(point['max_ms'], float(row['max_ms']))
        point['counted'] += int(row['counted'])
        point['rows'] += int(row['rows_returned'])
        by_version.setdefault(int(row['version']), {})[row['slot'][:width]] = int(row['runs'])
        last_run = max(last_run or '', row['last_run'] or '') or None
    latency: dict = {at: {} for at in slots}
    overall: dict = {}
    for row in conn.execute(
            f'SELECT {slot} AS slot, bucket, SUM(runs) AS runs FROM query_run_latency WHERE {where} '
            f'GROUP BY {slot}, bucket', params):
        buckets = latency.get(row['slot'][:width])
        if buckets is None:
            continue
        index, runs = int(row['bucket']), int(row['runs'])
        buckets[index] = buckets.get(index, 0) + runs
        overall[index] = overall.get(index, 0) + runs
    callers = list(conn.execute(
        'SELECT caller, SUM(runs) AS runs, SUM(errors) AS errors, SUM(timed) AS timed, '
        'SUM(duration_ms) AS duration_ms, SUM(counted) AS counted, SUM(rows_returned) AS rows_returned, '
        'MAX(last_run) AS last_run '
        f'FROM query_caller_hours WHERE {where} GROUP BY caller', params))
    sources = list(conn.execute(
        'SELECT source, SUM(runs) AS runs, SUM(errors) AS errors, SUM(timed) AS timed, SUM(duration_ms) AS duration_ms '
        f'FROM query_caller_hours WHERE {where} GROUP BY source', params))
    detail_where, detail_params = 'workspace = ?', [workspace]
    if name is not None:
        detail_where += ' AND query_name = ?'
        detail_params.append(name)
    if name is not None and version is not None:
        detail_where += ' AND version = ?'
        detail_params.append(version)
    detail_since = conn.execute(f'SELECT MIN(hour) AS since FROM query_caller_hours WHERE {detail_where}',
                                detail_params).fetchone()['since']

    def figures(counts, buckets):
        runs, timed, counted = counts['runs'], counts['timed'], counts['counted']
        max_ms = round(counts['max_ms'], 2) if timed else None
        return {
            'runs': runs,
            'errors': counts['errors'],
            'availability': round((runs - counts['errors']) / runs * 100, 3) if runs else None,
            'avg_ms': round(counts['duration_ms'] / timed, 2) if timed else None,
            'max_ms': max_ms,
            **{f'p{p}': percentile(buckets, p, max_ms) for p in PERCENTILES},
            'avg_rows': round(counts['rows'] / counted, 1) if counted else None,
            'rows': counts['rows'],
        }

    total = {key: sum(point[key] for point in series.values()) for key in ('runs', 'errors', 'timed', 'duration_ms',
                                                                         'counted', 'rows')}
    total['max_ms'] = max(point['max_ms'] for point in series.values())
    callers.sort(key=lambda row: (-int(row['runs']), row['caller']))
    shown, rest = callers[:TOP_CALLERS], callers[TOP_CALLERS:]

    def per_caller(row):
        timed = int(row['timed'])
        return {'caller': row['caller'] or None, 'runs': int(row['runs']), 'errors': int(row['errors']),
                'avg_ms': round(float(row['duration_ms']) / timed, 2) if timed else None,
                'avg_rows': round(int(row['rows_returned']) / int(row['counted']), 1) if int(row['counted']) else None,
                'last_run_at': row['last_run']}

    def per_source(row):
        timed = int(row['timed'])
        return {'source': row['source'], 'runs': int(row['runs']), 'errors': int(row['errors']),
                'avg_ms': round(float(row['duration_ms']) / timed, 2) if timed else None}

    suffix = ':00:00' if step == 'hour' else ' 00:00:00'
    common = {
        'window': window,
        'step': step,
        'from': f'{start}:00:00',
        'to': f'{upper}:00:00' if upper else now.strftime('%Y-%m-%d %H:%M:%S'),
        'detail_since': f'{detail_since}:00:00' if detail_since else None,
        'last_run_at': last_run,
        'summary': figures(total, overall),
        'series': [{'at': f'{at}{suffix}', **figures(series[at], latency[at])} for at in slots],
        'callers': [per_caller(row) for row in shown],
        'other_callers': {'callers': len(rest), 'runs': sum(int(row['runs']) for row in rest)},
        'sources': sorted((per_source(row) for row in sources), key=lambda row: (-row['runs'], row['source'])),
    }
    if name is None:
        return {**common, **_per_query(conn, where, params, figures)}
    return {
        'query': name,
        'version': version,
        **common,
        'versions': [{'version': number, 'runs': [runs.get(at, 0) for at in slots]}
                     for number, runs in sorted(by_version.items(), reverse=True)],
    }

TOP_QUERIES = 100


def _per_query(conn, where, params, figures):
    """Every query's figures over a window (metrics() with no query): the TOP_QUERIES with the most runs, most first,
    and the rest together."""
    rows = list(conn.execute(
        'SELECT query_name, SUM(runs) AS runs, SUM(errors) AS errors, SUM(timed) AS timed, '
        'SUM(duration_ms) AS duration_ms, MAX(max_duration_ms) AS max_ms, SUM(counted) AS counted, '
        f'SUM(rows_returned) AS rows_returned, MAX(last_run) AS last_run FROM query_run_hours WHERE {where} '
        'GROUP BY query_name', params))
    rows.sort(key=lambda row: (-int(row['runs']), row['query_name']))
    shown, rest = rows[:TOP_QUERIES], rows[TOP_QUERIES:]
    names = {row['query_name'] for row in shown}
    buckets: dict = {}
    for row in conn.execute(
            f'SELECT query_name, bucket, SUM(runs) AS runs FROM query_run_latency WHERE {where} '
            'GROUP BY query_name, bucket', params):
        if row['query_name'] in names:
            buckets.setdefault(row['query_name'], {})[int(row['bucket'])] = int(row['runs'])

    def per_query(row):
        counts = {'runs': int(row['runs']), 'errors': int(row['errors']), 'timed': int(row['timed']),
                  'duration_ms': float(row['duration_ms']), 'max_ms': float(row['max_ms']),
                  'counted': int(row['counted']), 'rows': int(row['rows_returned'])}
        return {'query': row['query_name'], **figures(counts, buckets.get(row['query_name'], {})),
                'last_run_at': row['last_run']}

    return {
        'queries': [per_query(row) for row in shown],
        'other_queries': {'queries': len(rest), 'runs': sum(int(row['runs']) for row in rest)},
    }
