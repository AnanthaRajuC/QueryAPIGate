"""A caller's own limits on concurrency, time and rows (ADR 0011, BACKLOG #94).

A key - or the role a signed-in user's token maps to - can carry `max_concurrent`, `query_timeout` and `max_rows`.
Each narrows the server's own limit, never widens it: the effective limit is the smaller of the two. They're applied
in engine.py, where every front door's queries meet - REST, ad-hoc SQL, MCP tools - so none can skip them. The caller
is the request's (`g.permission`); outside a request (the CLI, a saved export run from the shell) there is none, and
administrators have no limits of their own.

`max_concurrent` counts queries running at once, per caller: from the moment one is sent until its last row is read,
so a stream holds its slot for as long as it streams. With QUERYAPIGATE_REDIS_URL the count is in Redis - one for
every instance - and each slot has a lease (its time limit plus a margin), renewed while a stream runs, so a slot held
by a process that crashed is freed when its lease runs out. Without Redis, or while Redis is failing, each process
counts its own, as rate limits do (ratelimit.degraded()).

A saved query can carry limits of its own (QueryLimits, 2026-12-01): `max_concurrent` runs at once and a `rate_limit`
(with its `rate_limit_burst`) on its runs, across every caller - administrators too - to protect the database behind it
whoever calls. They're counted only where app.run_saved() hands them to the engine, so a cached answer, or a schema
lookup made on the way, never spends them; and they're checked before the caller's own slot is taken.

And every saved query has a share of this process's request threads (QUERYAPIGATE_QUERY_SHARE, default half, ADR
0036): a slow query - one of its runs here has passed SLOW, now or in the last SLOW_FOR - may hold at most that many
threads at once. Its further calls are refused at once with 503 query_share, so the other queries keep the rest: a
call that waited would hold a thread waiting. A fast query is never refused, however many threads it holds. The data
plane's share of its pool (serve.rs) is the same setting; it waits instead, which costs it nothing.
"""
import logging
import math
import secrets
import threading
import time
from dataclasses import dataclass

from . import config, ratelimit
from .errors import ApiError

log = logging.getLogger('queryapigate')

SLOW = 1.0  # seconds: a run this long makes its query slow, and held to its share of the threads
SLOW_FOR = 60.0  # seconds a query stays slow after such a run ends
LEASE_MARGIN = 30.0  # seconds a slot outlives its query's time limit, for a process that dies holding it
LEASE_WITHOUT_TIMEOUT = 3600.0  # a query with no time limit: renewed while it streams
RENEW_EVERY = 30.0

_ACQUIRE = """
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', now)
if redis.call('ZCARD', KEYS[1]) >= tonumber(ARGV[1]) then
  return 0
end
redis.call('ZADD', KEYS[1], now + tonumber(ARGV[3]), ARGV[2])
redis.call('EXPIRE', KEYS[1], math.ceil(tonumber(ARGV[3])) + 60)
return 1
"""
_RENEW = """
local t = redis.call('TIME')
local now = tonumber(t[1]) + tonumber(t[2]) / 1000000
redis.call('ZADD', KEYS[1], 'XX', now + tonumber(ARGV[2]), ARGV[1])
redis.call('EXPIRE', KEYS[1], math.ceil(tonumber(ARGV[2])) + 60)
return 1
"""
_PREFIX = 'qag:running:'


def caller():
    """The current request's Permission, or None (no request, or one not yet authenticated)."""
    from flask import g, has_request_context
    return g.get('permission') if has_request_context() else None


def timeout(requested):
    """The time limit to enforce: the smaller of what was asked for (already within the server's) and the caller's."""
    own = getattr(caller(), 'query_timeout', None)
    if own is None:
        return requested
    return own if requested is None else min(requested, own)


def rows(limit):
    """How many rows one call may return: the smaller of `limit` (the server's, for this kind of call) and the
    caller's own max_rows. `limit` None - no server limit - leaves the caller's."""
    own = getattr(caller(), 'max_rows', None)
    if own is None:
        return limit
    return own if limit is None else min(limit, own)


class _Local:
    """Running queries per caller, in this process - each a lease, as in Redis, so a slot never released (a stream
    abandoned without being closed) is freed when its lease runs out rather than never."""

    def __init__(self, clock=time.monotonic):
        self._clock = clock
        self._lock = threading.Lock()
        self._running = {}  # caller -> {token: lease end}

    def _live(self, name):
        now = self._clock()
        slots = {t: end for t, end in self._running.get(name, {}).items() if end > now}
        if slots:
            self._running[name] = slots
        else:
            self._running.pop(name, None)
        return slots

    def acquire(self, name, maximum, token, lease):
        with self._lock:
            slots = self._live(name)
            if len(slots) >= maximum:
                return False
            self._running[name] = {**slots, token: self._clock() + lease}
            return True

    def release(self, name, token):
        with self._lock:
            self._running.get(name, {}).pop(token, None)
            self._live(name)

    def renew(self, name, token, lease):
        with self._lock:
            if token in self._running.get(name, {}):
                self._running[name][token] = self._clock() + lease

    def running(self, name):
        with self._lock:
            return len(self._live(name))


class _Shared:
    """Running queries per caller, in Redis: a sorted set of slot tokens scored by when each lease ends."""

    RETRY_AFTER_FAILURE = 5.0

    def __init__(self, url, client=None):
        import redis
        self._error = redis.RedisError
        self._client = client or redis.Redis.from_url(url, socket_timeout=0.5, socket_connect_timeout=0.5)
        self._acquire = self._client.register_script(_ACQUIRE)
        self._renew = self._client.register_script(_RENEW)
        self._fallback = _Local()
        self._skip_until = 0.0
        self._local_tokens = set()  # slots the fallback holds, so their release goes there too

    def _down(self, error):
        self._skip_until = time.monotonic() + self.RETRY_AFTER_FAILURE
        ratelimit._note_failure(error)

    def acquire(self, name, maximum, token, lease):
        if time.monotonic() >= self._skip_until:
            try:
                return bool(self._acquire(keys=[_PREFIX + name], args=[maximum, token, lease]))
            except self._error as error:
                self._down(error)
        else:
            ratelimit._note_failure(None)
        self._local_tokens.add(token)
        return self._fallback.acquire(name, maximum, token, lease)

    def release(self, name, token):
        if token in self._local_tokens:
            self._local_tokens.discard(token)
            return self._fallback.release(name, token)
        try:
            self._client.zrem(_PREFIX + name, token)
        except self._error as error:  # the lease frees it
            self._down(error)

    def renew(self, name, token, lease):
        if token in self._local_tokens:
            return
        try:
            self._renew(keys=[_PREFIX + name], args=[token, lease])
        except self._error as error:
            self._down(error)

    def running(self, name):
        try:
            self._client.zremrangebyscore(_PREFIX + name, '-inf', time.time())
            return int(self._client.zcard(_PREFIX + name))
        except self._error:
            return self._fallback.running(name)


_counters: dict = {}  # QUERYAPIGATE_REDIS_URL (or None) -> its counter
_counters_lock = threading.Lock()


def counter():
    """The running-query counter for this process: shared through Redis when QUERYAPIGATE_REDIS_URL is set."""
    url = config.redis_url()
    with _counters_lock:
        if url not in _counters:
            _counters[url] = _Shared(url) if url else _Local()
        return _counters[url]


class Slot:
    """One running query's place in its caller's max_concurrent - released exactly once, however the query ends."""

    def __init__(self, name, token, lease, store):
        self._name, self._token, self._lease, self._store = name, token, lease, store
        self._renewed = time.monotonic()
        self._released = False

    def renew(self):
        """Keep the lease alive while a stream runs - at most once every RENEW_EVERY seconds."""
        if not self._released and time.monotonic() - self._renewed >= RENEW_EVERY:
            self._renewed = time.monotonic()
            self._store.renew(self._name, self._token, self._lease)

    def release(self):
        if not self._released:
            self._released = True
            self._store.release(self._name, self._token)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.release()


class _Slots:
    """A caller's slot and a saved query's own, held and released together."""

    def __init__(self, slots):
        self._slots = slots

    def renew(self):
        for slot in self._slots:
            slot.renew()

    def release(self):
        for slot in self._slots:
            slot.release()

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.release()


def share_of(threads, share):
    """How many of ``threads`` one saved query may hold while it's slow: at least one, and None - no share - when it's
    all of them (as serve.rs's share_of())."""
    held = max(1, int(threads * share))
    return None if held >= threads else held


class _Shares:
    """Every saved query's runs in this process, for its share of the request threads (ADR 0036)."""

    def __init__(self):
        self._lock = threading.Lock()
        self._running = {}  # budget -> {token: started}
        self._slow_until = {}  # budget -> monotonic time it stops being slow
        self._said = set()  # budgets whose share has been logged

    def take(self, budget, held):
        """A token for one run of the query ``budget``, or None when it's slow and already runs ``held`` at once."""
        now = time.monotonic()
        token = secrets.token_hex(8)
        with self._lock:
            running = self._running.setdefault(budget, {})
            if len(running) >= held and (self._slow_until.get(budget, 0.0) > now
                                         or any(now - started >= SLOW for started in running.values())):
                first = budget not in self._said
                self._said.add(budget)
                token = None
            else:
                running[token] = now
                first = False
        if first:
            log.warning("Saved query '%s' is slow and holds its share of this process's request threads (%d of %d, "
                        'QUERYAPIGATE_QUERY_SHARE): its further calls are refused with 503 until one of its runs '
                        'ends. Said once per query.', budget.split('~', 1)[-1], held, config.threads())
        return token

    def streaming(self, budget, token):
        """A stream's first row is out: whether its query was slow is decided now. What follows is the client reading,
        which says nothing of the database - a caller streaming slowly must not make the query slow for everyone, and
        its further calls refused (graduation review, 2026-12-04). It still holds its place in the share."""
        now = time.monotonic()
        with self._lock:
            running = self._running.get(budget, {})
            started = running.get(token)
            if started is None:
                return
            if now - started >= SLOW:
                self._slow_until[budget] = now + SLOW_FOR
            running[token] = math.inf  # never slow from here on: now - inf is -inf

    def give_back(self, budget, token):
        now = time.monotonic()
        with self._lock:
            running = self._running.get(budget, {})
            started = running.pop(token, now)
            if now - started >= SLOW:
                self._slow_until[budget] = now + SLOW_FOR
            if not running:
                self._running.pop(budget, None)
                if self._slow_until.get(budget, 0.0) <= now:
                    self._slow_until.pop(budget, None)

    def clear(self):
        with self._lock:
            self._running.clear()
            self._slow_until.clear()
            self._said.clear()


_shares = _Shares()


class _Share:
    """One run's place in its query's share of the threads - given back exactly once."""

    def __init__(self, budget, token):
        self._budget, self._token = budget, token
        self._released = False
        self._streaming = False

    def renew(self):
        """A stream's row went out (engine._drain()): from its first, the run is the client's reading, not slow."""
        if not self._streaming:
            self._streaming = True
            _shares.streaming(self._budget, self._token)

    def release(self):
        if not self._released:
            self._released = True
            _shares.give_back(self._budget, self._token)

    def __enter__(self):
        return self

    def __exit__(self, *_):
        self.release()


def _take_share(query):
    """query's place in its share of this process's request threads, or None when there is no share - 503
    query_share when it's slow and holds it all."""
    held = share_of(config.threads(), config.query_share())
    if held is None:
        return None
    token = _shares.take(query.budget, held)
    if token is None:
        from . import alerts, metrics
        metrics.inc_query_share_refused(query.name)
        alerts.note_rate_limited('share', tuple(query.budget.split('~', 1)))
        raise ApiError(f"The saved query '{query.name}' is slow right now and already runs {held} calls at once here, "
                       "its share of this server's request threads - retry when one finishes", 503,
                       code='query_share', retry_after=1)
    return _Share(query.budget, token)


class _NoSlot:
    def renew(self):
        pass

    def release(self):
        pass

    def __enter__(self):
        return self

    def __exit__(self, *_):
        pass


NO_SLOT = _NoSlot()


@dataclass(frozen=True)
class QueryLimits:
    """A saved query's own limits, for every caller: `budget` is what they're counted under - `<workspace>~<name>`,
    as a caller's are, since names repeat across workspaces."""
    name: str
    budget: str
    max_concurrent: int | None
    rate_limit: tuple | None
    rate_limit_burst: int | None


def for_query(name, saved):
    """The QueryLimits of a saved query's version ``saved`` (its stored fields), or None when it has none. Read
    leniently, as a key's stored grants are: a malformed stored limit is none, never a refusal."""
    maximum = saved.get('max_concurrent')
    maximum = maximum if isinstance(maximum, int) and not isinstance(maximum, bool) and maximum >= 1 else None
    try:
        rate = config.parse_rate_limit(saved['rate_limit']) if saved.get('rate_limit') else None
    except ValueError:
        rate = None
    burst = saved.get('rate_limit_burst')
    try:
        config.check_burst(burst, rate, 'rate_limit_burst')
    except ValueError:
        burst = None
    if maximum is None and rate is None:
        return None
    from . import scope
    return QueryLimits(name, f'{scope.current()}~{name}', maximum, rate, burst)


def of_query(name, saved):
    """for_query(), or a QueryLimits with none of its own: every saved query's run counts in its share of the
    threads."""
    own = for_query(name, saved)
    if own is not None:
        return own
    from . import scope
    return QueryLimits(name, f'{scope.current()}~{name}', None, None, None)


def _check_query_rate(query):
    """Count one run against the query's own rate_limit: 429 query_rate_limited when it's spent. Counted in the app's
    query limiter - in Redis when QUERYAPIGATE_REDIS_URL is set, so one budget across instances."""
    from flask import current_app, has_app_context, has_request_context, request

    from . import alerts, metrics
    if query.rate_limit is None or not has_app_context():
        return
    if has_request_context() and 'query' in request.environ.get('queryapigate.rate_counted', {}):
        return  # a data plane counted this call in the same bucket before forwarding it (dataplane.counted())
    count, period = query.rate_limit
    allowed, _remaining, retry_after = current_app.extensions['queryapigate_query_limiter'].hit(
        query.budget, count, period, query.rate_limit_burst)
    if not allowed:
        metrics.inc_rate_limit_rejection()
        alerts.note_rate_limited('query', tuple(query.budget.split('~', 1)))
        shown = config.format_rate_limit(query.rate_limit)
        raise ApiError(f"The saved query '{query.name}' runs at most {shown} across all callers - retry after "
                       f'{retry_after}s', 429, code='query_rate_limited', retry_after=retry_after)


def acquire(query_timeout=None, query=None):
    """A slot in the caller's max_concurrent for one query - or 429 too_many_concurrent when they're all taken. A
    caller without max_concurrent gets NO_SLOT, which costs nothing. Use as a context manager, or release() it.

    ``query``, a saved query's QueryLimits: its rate_limit is counted first (429 query_rate_limited), then its share of
    this process's threads (503 query_share), then, after the caller's slot, a slot in its own max_concurrent (429
    query_busy) - all held and released with the caller's."""
    slots = []
    if query is not None:
        if query.rate_limit is not None:  # most queries have none: skip the request lookups it costs
            _check_query_rate(query)
        share = _take_share(query)
        if share is not None:
            slots.append(share)
    lease = (query_timeout or LEASE_WITHOUT_TIMEOUT) + LEASE_MARGIN
    permission = caller()
    maximum = getattr(permission, 'max_concurrent', None)
    store = counter()
    if maximum is not None:
        token = secrets.token_hex(8)
        name = ratelimit.budget_name(permission)
        if not store.acquire(name, maximum, token, lease):
            for slot in slots:
                slot.release()
            raise ApiError(f'This caller already has {maximum} queries running, its max_concurrent - retry when one '
                           'finishes', 429, code='too_many_concurrent', retry_after=1, max_concurrent=maximum)
        slots.append(Slot(name, token, lease, store))
    if query is not None and query.max_concurrent is not None:
        token = secrets.token_hex(8)
        name = f'query:{query.budget}'  # no caller's budget starts so: a workspace name has no ':'
        if not store.acquire(name, query.max_concurrent, token, lease):
            for slot in slots:
                slot.release()
            from . import alerts
            alerts.note_rate_limited('query', tuple(query.budget.split('~', 1)))
            raise ApiError(f"The saved query '{query.name}' already has {query.max_concurrent} runs in progress, its "
                           'max_concurrent - retry when one finishes', 429, code='query_busy', retry_after=1,
                           max_concurrent=query.max_concurrent)
        slots.append(Slot(name, token, lease, store))
    if not slots:
        return NO_SLOT
    return slots[0] if len(slots) == 1 else _Slots(slots)


def effective(grants):
    """What a key's or role's limits (its stored grants) come to against the server's now - for /api/v1/api-keys."""
    def smaller(own, server):
        return server if own is None else own if server is None else min(own, server)

    own_rows = grants.get('max_rows')
    return {'max_concurrent': grants.get('max_concurrent'),
            'query_timeout': smaller(grants.get('query_timeout'), config.query_timeout()),
            'max_rows': {'page': smaller(own_rows, config.max_page_size()),
                         'stream': smaller(own_rows, config.stream_max_rows()),
                         'mcp': smaller(own_rows, config.mcp_max_rows())}}
