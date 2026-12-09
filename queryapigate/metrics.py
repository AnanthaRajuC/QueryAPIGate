"""In-process metrics, rendered as Prometheus text exposition format at ``/metrics``.

Counters and histograms live in this process's memory - correct for the image this project ships (gunicorn
with a single worker; see the Dockerfile, which explains why in a comment next to ``--workers 1``) but not
for a multi-process deployment, which would need a shared backing store instead (e.g. ``prometheus_client``
in its multiprocess mode) - nothing here does that.
"""
import bisect
import hmac
import threading
import time

from . import pool

_STARTED = time.time()  # when this process loaded this module, as it starts: when the counters below began

_BUCKETS = (0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1.0, 2.5, 5.0, 10.0, 30.0, 60.0)

_lock = threading.Lock()
_request_counts: dict[tuple, int] = {}  # (method, endpoint, status, key) -> int
_request_hist: dict[tuple, list] = {}   # (method, endpoint) -> [count per bucket in _BUCKETS..., +Inf count]
_request_sum: dict[tuple, float] = {}   # (method, endpoint) -> total seconds
_query_counts: dict[tuple, int] = {}    # (connection, dialect, status, key) -> int
_query_hist: dict[tuple, list] = {}     # (connection, dialect) -> [count per bucket...]
_query_sum: dict[tuple, float] = {}     # (connection, dialect) -> total seconds
_stream_counts: dict[tuple, int] = {}   # (connection, dialect, status, key) -> int
_row_counts: dict[tuple, int] = {}      # (connection, dialect, key) -> total rows returned
_serialization_hist: dict[tuple, list] = {}  # (format,) -> [count per bucket...]
_serialization_sum: dict[tuple, float] = {}  # (format,) -> total seconds
_active_queries = 0                     # queries currently executing (paged or mid-stream)
_rate_limit_rejections = 0
_rate_limit_fallbacks = 0
_cache_hits = 0                         # responses served from cache.ResponseCache/rediscache.RedisResponseCache
_cache_misses = 0
_history_runs: dict[tuple, int] = {}  # (outcome,) -> runs: recorded / sampled_out / dropped / failed
_events_late = 0                        # events the run store acknowledged after its settle window (ADR 0029)
_dataplane_served: dict[tuple, int] = {}  # (connection,) -> saved-query calls a data plane served itself (ADR 0028)
_dataplane_kept: dict[tuple, int] = {}    # (query, reason) -> calls a data plane asked a plan for and got none
_query_share_refused: dict[tuple, int] = {}  # (query,) -> calls refused while the query held its share (ADR 0036)
_saved_query_calls: dict[tuple, int] = {}  # (query, status, cache) -> calls of a saved query


def _bucket_index(elapsed):
    return bisect.bisect_left(_BUCKETS, elapsed)


def authorized(authorization, peer):
    """Whether a request may read /metrics. With QUERYAPIGATE_METRICS_TOKEN set, only with `Authorization: Bearer <that
    token>` - the Helm chart sets one, since its ingress would otherwise publish the counts, and the key, query and
    connection names in their labels (ADR 0017's review). Unset, a server that needs a credential answers only a client
    on this machine (``peer``, the connection's real address, is loopback - rc1, B9: before, anyone who could reach it);
    an open server answers anyone, as it answers everything. REST's, the MCP server's and the events server's /metrics
    all ask this."""
    from . import apikeys, config, governance
    token = config.metrics_token()
    if token is None:
        return governance.is_loopback(peer) or not apikeys.auth_required()
    scheme, _, supplied = (authorization or '').strip().partition(' ')
    return scheme.lower() == 'bearer' and hmac.compare_digest(supplied.strip().encode(), token.encode())


UNAUTHORIZED = ('Unauthorized - /metrics needs its token (QUERYAPIGATE_METRICS_TOKEN), or, without one, a client on '
                'this machine')


ADMINISTRATOR_VIAS = ('sso', 'token', 'break-glass')  # how a named administrator signs in (admins.permission_for())


def label_for(permission):
    """The `key` label a caller is counted under: an API key's name - an application's - but `admin` for every named
    administrator, as `jwt` is for every signed-in user. An administrator is a person, often named after themselves
    (an SSO sign-in takes their username); /metrics is no place for a person's name, and the audit log already says
    which administrator did what (ADR 0017's review)."""
    if permission is None:
        return '-'
    if getattr(permission, 'via', None) in ADMINISTRATOR_VIAS:
        return 'admin'
    return permission.name or '-'


def _in_workspace(name):
    """A key's or connection's label, qualified by its workspace outside `default` - `team-b/partner` - since two
    workspaces may each have a `partner` (ADR 0023). `default`'s names stay as they were, so a server with one
    workspace counts exactly as before. `-` (no key at all) is never qualified; `admin` - the administrators - is, as
    any name: administrators acting in team-b are `team-b/admin`. Before 0.52 it wasn't, so a key or a connection
    named `admin` in one workspace was counted with every workspace's (a connection still may be called that)."""
    from . import scope
    workspace = scope.current()
    if workspace == 'default' or not isinstance(name, str) or name == '-':
        return name
    return f'{workspace}/{name}'


def _key_label(key):
    """Every signed-in user (jwtauth.py: callers named `jwt:<user>`) is counted under one `jwt` label: one label
    value per user would grow these counters - and every Prometheus series built on them - with the user base."""
    if isinstance(key, str) and key.startswith(('jwt:', 'mcp:')):
        return _in_workspace(key.split(':', 1)[0])
    return _in_workspace(key)


def observe_request(method, endpoint, status, elapsed, key='-'):
    """`key` is the calling API key's name ('admin' for QUERYAPIGATE_API_KEY, '-' when none is configured), kept
    on the request/query counters (audit: who did what) but not the latency histograms, so the number of
    distinct keys never multiplies the size of the bucketed output."""
    observe_requests(method, endpoint, status, (elapsed,), key)


def observe_requests(method, endpoint, status, elapsed, key='-'):
    """observe_request() for several calls with the same labels at once, ``elapsed`` one duration each - the labels
    worked out and the lock taken once (the runs a data plane reports, ADR 0028)."""
    with _lock:
        count_key = (method, endpoint, status, _key_label(key))
        _request_counts[count_key] = _request_counts.get(count_key, 0) + len(elapsed)
        hkey = (method, endpoint)
        counts = _request_hist.setdefault(hkey, [0] * (len(_BUCKETS) + 1))
        for seconds in elapsed:
            counts[_bucket_index(seconds)] += 1
        _request_sum[hkey] = _request_sum.get(hkey, 0.0) + sum(elapsed)


def inc_dataplane_served(connection_name, count):
    """`count` saved-query calls a data plane answered itself on `connection_name` (its runs report)."""
    connection_name = _in_workspace(connection_name)
    with _lock:
        _dataplane_served[(connection_name,)] = _dataplane_served.get((connection_name,), 0) + count


def inc_dataplane_kept(query_name, reason):
    """A call a data plane forwarded asking for a plan, run here, and given none - dataplane.KEPT_REASONS says why."""
    query_name = _in_workspace(query_name)
    with _lock:
        _dataplane_kept[(query_name, reason)] = _dataplane_kept.get((query_name, reason), 0) + 1


CACHE_RESULTS = ('hit', 'miss', 'none')


def observe_saved_query_calls(query_name, status, count=1, cache='none'):
    """`count` calls of the saved query `query_name` that ended with HTTP `status`: through /q/<name>, answered here,
    by a data plane, or from either's cache, and as an MCP tool - every call the API counters count as one, by the
    query it was for. `cache` says what its response cache did: `hit` (answered from it, the database not asked),
    `miss` (asked the database, and kept the answer), or `none` (not cached). The Console's Home and Flow tab draw
    their traffic from it. One series per saved query, status and cache result, so it grows with the queries a server
    has, not with its callers."""
    query_name = _in_workspace(query_name)
    with _lock:
        key = (query_name, str(status), cache if cache in CACHE_RESULTS else 'none')
        _saved_query_calls[key] = _saved_query_calls.get(key, 0) + count


def inc_query_share_refused(query_name):
    """A call refused with 503 query_share: its saved query was slow and held its share of the request threads."""
    query_name = _in_workspace(query_name)
    with _lock:
        _query_share_refused[(query_name,)] = _query_share_refused.get((query_name,), 0) + 1


def observe_query(connection_name, dialect, status, elapsed, key='-'):
    observe_queries(connection_name, dialect, status, (elapsed,), key)


def observe_queries(connection_name, dialect, status, elapsed, key='-'):
    """observe_query() for several queries with the same labels at once, as observe_requests() is."""
    connection_name = _in_workspace(connection_name)
    with _lock:
        count_key = (connection_name, dialect, status, _key_label(key))
        _query_counts[count_key] = _query_counts.get(count_key, 0) + len(elapsed)
        hkey = (connection_name, dialect)
        counts = _query_hist.setdefault(hkey, [0] * (len(_BUCKETS) + 1))
        for seconds in elapsed:
            counts[_bucket_index(seconds)] += 1
        _query_sum[hkey] = _query_sum.get(hkey, 0.0) + sum(elapsed)


def observe_stream(connection_name, dialect, status, key='-'):
    """A separate counter from observe_query(): a streaming export can run for minutes, so mixing its
    duration into the regular per-query latency histogram would make that histogram's percentiles
    meaningless for the fast, page-at-a-time queries it actually describes. There is deliberately no
    equivalent streaming latency histogram here for the same reason - just how many started and how they
    ended."""
    connection_name = _in_workspace(connection_name)
    with _lock:
        count_key = (connection_name, dialect, status, _key_label(key))
        _stream_counts[count_key] = _stream_counts.get(count_key, 0) + 1


def observe_rows(connection_name, dialect, key, count):
    """Rows actually returned to the caller - the trimmed page for a paged query, or however many made it
    out before a streaming export finished or failed partway through (see engine._drain()); not split by
    status, since a partial streamed count is still data that left the server, not nothing."""
    connection_name = _in_workspace(connection_name)
    with _lock:
        row_key = (connection_name, dialect, _key_label(key))
        _row_counts[row_key] = _row_counts.get(row_key, 0) + count


def observe_serialization(output_format, elapsed):
    """How long formats.render() took to build the response body - JSON/CSV/TSV/XML/YAML/XLSX encoding,
    after the query itself has already finished. Only ever called for a paged (non-streaming) response:
    streaming formats it row by row, interleaved with network I/O, so there's no single "serialization
    happened here" span to measure the way there is for a page built in memory up front."""
    observe_serializations(output_format, (elapsed,))


def observe_serializations(output_format, elapsed):
    """observe_serialization() for several responses at once, as observe_requests() is."""
    with _lock:
        hkey = (output_format,)
        counts = _serialization_hist.setdefault(hkey, [0] * (len(_BUCKETS) + 1))
        for seconds in elapsed:
            counts[_bucket_index(seconds)] += 1
        _serialization_sum[hkey] = _serialization_sum.get(hkey, 0.0) + sum(elapsed)


def inc_active_query():
    global _active_queries
    with _lock:
        _active_queries += 1


def dec_active_query():
    """Pairs with inc_active_query(). For a paged query the whole span is one function call
    (engine.execute_sql); for a streaming export the connection stays checked out for as long as the client
    keeps reading, so the increment happens once in engine.stream_sql() but the decrement is deferred to
    engine._drain() - whichever of the two actually turns out to be where the query stops being active."""
    global _active_queries
    with _lock:
        _active_queries -= 1


def inc_rate_limit_rejection(count=1):
    global _rate_limit_rejections
    with _lock:
        _rate_limit_rejections += count


def inc_rate_limit_fallback():
    global _rate_limit_fallbacks
    with _lock:
        _rate_limit_fallbacks += 1


def inc_cache_hit(count=1):
    global _cache_hits
    with _lock:
        _cache_hits += count


def inc_history(outcome, count=1):
    with _lock:
        _history_runs[(outcome,)] = _history_runs.get((outcome,), 0) + count


def inc_events_late(count=1):
    global _events_late
    with _lock:
        _events_late += count


def history_counts():
    """Runs by history outcome since this process started: recorded, sampled_out, dropped, failed."""
    with _lock:
        return {outcome: count for (outcome,), count in _history_runs.items()}


def inc_cache_miss(count=1):
    global _cache_misses
    with _lock:
        _cache_misses += count


def summary_for_key(name):
    """Live usage for one API key's name, aggregated from the same counters /metrics renders - queries run,
    of those how many failed, and rows returned. No latency figure: the request/query duration histograms
    are deliberately not split by key (see observe_request()'s docstring), so there is nothing to average
    per key without changing that trade-off."""
    name = _in_workspace(name)
    with _lock:
        queries = sum(count for (_, _, _, key), count in _query_counts.items() if key == name)
        errors = sum(count for (_, _, status, key), count in _query_counts.items()
                     if key == name and status == 'error')
        rows = sum(count for (_, _, key), count in _row_counts.items() if key == name)
    return {'queries': queries, 'errors': errors, 'rows': rows}


def summary_for_connection(name):
    """Live usage for one connection name, aggregated the same way as summary_for_key() - plus an average
    query latency, which *is* available here: the duration histograms are keyed by (connection, dialect),
    and a connection has exactly one dialect, so this is an unambiguous per-connection average."""
    name = _in_workspace(name)
    with _lock:
        queries = sum(count for (conn, _, _, _), count in _query_counts.items() if conn == name)
        errors = sum(count for (conn, _, status, _), count in _query_counts.items()
                     if conn == name and status == 'error')
        rows = sum(count for (conn, _, _), count in _row_counts.items() if conn == name)
        elapsed = sum(total for (conn, _), total in _query_sum.items() if conn == name)
        sampled = sum(sum(counts) for (conn, _), counts in _query_hist.items() if conn == name)
    avg_duration_ms = round(elapsed / sampled * 1000, 1) if sampled else None
    return {'queries': queries, 'errors': errors, 'rows': rows, 'avg_duration_ms': avg_duration_ms}


def _escape(value):
    return str(value).replace('\\', '\\\\').replace('"', '\\"').replace('\n', '\\n')


def _labels(pairs):
    return '{' + ','.join(f'{name}="{_escape(value)}"' for name, value in pairs) + '}'


def _render_counter(lines, name, help_text, label_names, counts):
    lines.append(f'# HELP {name} {help_text}')
    lines.append(f'# TYPE {name} counter')
    for key in sorted(counts):
        lines.append(f'{name}{_labels(zip(label_names, key, strict=False))} {counts[key]}')


def _render_histogram(lines, name, help_text, label_names, hist, totals):
    lines.append(f'# HELP {name} {help_text}')
    lines.append(f'# TYPE {name} histogram')
    for key in sorted(hist):
        labels = list(zip(label_names, key, strict=False))
        cumulative = 0
        # hist has one more count than there are edges - the +Inf bucket, written after this loop
        for edge, count in zip(_BUCKETS, hist[key], strict=False):
            cumulative += count
            lines.append(f'{name}_bucket{_labels([*labels, ("le", edge)])} {cumulative}')
        cumulative += hist[key][-1]  # the +Inf bucket
        lines.append(f'{name}_bucket{_labels([*labels, ("le", "+Inf")])} {cumulative}')
        lines.append(f'{name}_sum{_labels(labels)} {totals.get(key, 0.0)}')
        lines.append(f'{name}_count{_labels(labels)} {cumulative}')


def render(cache=None):
    """The current metrics as Prometheus text exposition format. `cache` is the live response-cache
    instance (cache.ResponseCache or rediscache.RedisResponseCache, app.extensions['queryapigate_cache']) -
    passed in by the /metrics route rather than imported here, since the cache lives per-Flask-app, not as
    a module-level singleton the way pool.py's shared pool does."""
    with _lock:
        request_counts = dict(_request_counts)
        request_hist = {k: list(v) for k, v in _request_hist.items()}
        request_sum = dict(_request_sum)
        query_counts = dict(_query_counts)
        query_hist = {k: list(v) for k, v in _query_hist.items()}
        query_sum = dict(_query_sum)
        stream_counts = dict(_stream_counts)
        row_counts = dict(_row_counts)
        serialization_hist = {k: list(v) for k, v in _serialization_hist.items()}
        serialization_sum = dict(_serialization_sum)
        active_queries = _active_queries
        rejections = _rate_limit_rejections
        fallbacks = _rate_limit_fallbacks
        cache_hits = _cache_hits
        cache_misses = _cache_misses
        history_runs = dict(_history_runs)
        events_late = _events_late
        dataplane_served = dict(_dataplane_served)
        dataplane_kept = dict(_dataplane_kept)
        query_share_refused = dict(_query_share_refused)
        saved_query_calls = dict(_saved_query_calls)

    lines = ['# HELP process_start_time_seconds When this process started, in seconds since the Unix epoch.',
             '# TYPE process_start_time_seconds gauge', f'process_start_time_seconds {_STARTED:.3f}']
    _render_counter(lines, 'queryapigate_requests_total', 'Total HTTP requests.',
                    ('method', 'endpoint', 'status', 'key'), request_counts)
    _render_histogram(lines, 'queryapigate_request_duration_seconds', 'HTTP request latency in seconds.',
                      ('method', 'endpoint'), request_hist, request_sum)
    _render_counter(lines, 'queryapigate_queries_total', 'Total SQL queries executed.',
                    ('connection', 'dialect', 'status', 'key'), query_counts)
    _render_histogram(lines, 'queryapigate_query_duration_seconds', 'SQL query latency in seconds.',
                      ('connection', 'dialect'), query_hist, query_sum)
    _render_counter(lines, 'queryapigate_saved_query_calls_total',
                    'Calls of a saved query by HTTP status and what its response cache did (hit, miss, none) - '
                    'through /q/<name>, a data plane or MCP.',
                    ('query', 'status', 'cache'), saved_query_calls)
    _render_counter(lines, 'queryapigate_stream_exports_total', 'Total streaming (stream=true) exports started.',
                    ('connection', 'dialect', 'status', 'key'), stream_counts)
    _render_counter(lines, 'queryapigate_rows_returned_total', 'Total rows returned by SQL queries.',
                    ('connection', 'dialect', 'key'), row_counts)
    _render_histogram(lines, 'queryapigate_serialization_duration_seconds',
                      'Response body serialization latency in seconds, by output format (paged responses only).',
                      ('format',), serialization_hist, serialization_sum)

    _render_counter(lines, 'queryapigate_history_runs_total',
                    'Saved-query runs by what happened to their history entry: recorded, sampled_out (not kept '
                    'by QUERYAPIGATE_HISTORY_SAMPLE_RATE), dropped (the write queue was full) or failed (the '
                    'write itself failed).', ('outcome',), history_runs)
    from . import history  # imported here: history imports this module
    lines.append('# HELP queryapigate_history_pending Saved-query runs queued for the next batched history write.')
    lines.append('# TYPE queryapigate_history_pending gauge')
    lines.append(f'queryapigate_history_pending {history.pending_count()}')
    from . import runstore
    if runstore.enabled():
        lines.append('# HELP queryapigate_events_late_total Events the run store acknowledged after its settle window: '
                     'a client resuming from a newer id can miss one (ADR 0029).')
        lines.append('# TYPE queryapigate_events_late_total counter')
        lines.append(f'queryapigate_events_late_total {events_late}')

    if dataplane_served or dataplane_kept:  # only behind a data plane (ADR 0028)
        _render_counter(lines, 'queryapigate_dataplane_served_total',
                        'Saved-query calls a data plane answered itself, by connection; the rest of '
                        'queryapigate_queries_total ran here.', ('connection',), dataplane_served)
        _render_counter(lines, 'queryapigate_dataplane_kept_total',
                        'Saved-query calls a data plane asked a plan for that stay with this server, by query and '
                        'why (dataplane.KEPT_REASONS; logged once per query version).', ('query', 'reason'),
                        dataplane_kept)

    if query_share_refused:  # only once a slow query has held its share (limits.py, ADR 0036)
        _render_counter(lines, 'queryapigate_query_share_refused_total',
                        'Saved-query calls refused with 503 query_share: the query was slow and held its share of '
                        'the request threads (QUERYAPIGATE_QUERY_SHARE).', ('query',), query_share_refused)

    lines.append('# HELP queryapigate_active_queries SQL queries currently executing (paged or mid-stream).')
    lines.append('# TYPE queryapigate_active_queries gauge')
    lines.append(f'queryapigate_active_queries {active_queries}')

    lines.append('# HELP queryapigate_pool_idle_connections Idle pooled database connections currently held.')
    lines.append('# TYPE queryapigate_pool_idle_connections gauge')
    shared = pool.get_pool()
    lines.append(f'queryapigate_pool_idle_connections {shared.idle_count() if shared else 0}')

    lines.append('# HELP queryapigate_pool_active_connections Pooled database connections checked out right '
                 'now (not capped - see pool.py - purely observability).')
    lines.append('# TYPE queryapigate_pool_active_connections gauge')
    lines.append(f'queryapigate_pool_active_connections {shared.active_count() if shared else 0}')

    lines.append('# HELP queryapigate_rate_limit_rejections_total Requests rejected by the rate limiter.')
    lines.append('# TYPE queryapigate_rate_limit_rejections_total counter')
    lines.append(f'queryapigate_rate_limit_rejections_total {rejections}')

    lines.append('# HELP queryapigate_rate_limit_fallbacks_total Rate-limit checks counted in this process instead '
                 'of Redis, because Redis failed.')
    lines.append('# TYPE queryapigate_rate_limit_fallbacks_total counter')
    lines.append(f'queryapigate_rate_limit_fallbacks_total {fallbacks}')

    lines.append('# HELP queryapigate_cache_hits_total Responses served from the cache_ttl response cache.')
    lines.append('# TYPE queryapigate_cache_hits_total counter')
    lines.append(f'queryapigate_cache_hits_total {cache_hits}')

    lines.append('# HELP queryapigate_cache_misses_total Cacheable requests not found in the response cache.')
    lines.append('# TYPE queryapigate_cache_misses_total counter')
    lines.append(f'queryapigate_cache_misses_total {cache_misses}')

    lines.append('# HELP queryapigate_cache_entries Responses currently held in the response cache.')
    lines.append('# TYPE queryapigate_cache_entries gauge')
    lines.append(f'queryapigate_cache_entries {cache.size() if cache is not None else 0}')

    from . import jobs, webhooks  # each says nothing while it's off (ADR 0035)
    lines += jobs.metrics_lines()
    lines += webhooks.metrics_lines()
    return '\n'.join(lines) + '\n'
