"""A small thread-safe pool of live database connections.

Only *idle* connections are pooled: a connection is checked out exclusively by one request, and on the way
back it is reset (its transaction ended) and kept for reuse - unless the request failed, in which case its
state is unknown and it is closed instead. The pool bounds how many idle connections are kept around, and -
when a connection sets max_connections (F-03) - how many of that one connection may be checked out at once:
over the cap, checkout() fails fast with 503 pool_exhausted rather than opening an unbounded number of
sockets to a database that has its own connection limit.
"""
import atexit
import hashlib
import json
import logging
import threading
import time
from collections import deque
from contextlib import contextmanager

from . import config, scope
from .errors import ApiError

log = logging.getLogger('queryapigate')

# A connection that has been idle for less than this is trusted without a round trip to check it.
VALIDATE_AFTER = 5.0  # seconds


class Session:
    """A connection plus what the driver wants to remember about it (e.g. limits already applied)."""

    def __init__(self, conn, driver, expires_at=None):
        self.conn = conn
        self.driver = driver
        self.state = {}
        self.idle_since = time.monotonic()
        # when its credentials stop being usable - a lease from Vault (ADR 0015) - or None: retired before then
        self.expires_at = expires_at

    def expired(self, now=None):
        return self.expires_at is not None and (now or time.monotonic()) >= self.expires_at

    def close(self):
        try:
            self.driver.close(self)
        except Exception:  # a connection that cannot be closed cleanly is gone anyway
            log.debug('Error while closing a connection', exc_info=True)


def _cap(details):
    """A connection's max_connections, or None for no cap. Guards against a bad stored value (a cap set before
    validation existed, a hand-edited store) so a non-positive or non-integer one never silently caps at 0."""
    cap = details.get('max_connections') if isinstance(details, dict) else None
    return cap if isinstance(cap, int) and not isinstance(cap, bool) and cap >= 1 else None


def fingerprint(details, read_only):
    """Pool key: connections are interchangeable when their settings and read-only mode are identical - within one
    workspace (ADR 0023). Two workspaces' connections with the same settings never share a session: a session keeps
    what was made in it (a temporary table, an in-memory DuckDB's tables), and that is one team's."""
    blob = json.dumps([scope.current(), details], sort_keys=True, default=str)
    return hashlib.sha256(blob.encode('utf-8')).hexdigest(), bool(read_only)


class ConnectionPool:
    def __init__(self):
        self._idle = {}  # key -> deque of Sessions, least recently used on the left
        self._active = 0  # total checked out right now, for observability (idle_count()'s live counterpart)
        self._active_by_conn = {}  # connection hash (fingerprint()[0]) -> checked out now, for the per-connection cap
        self._lock = threading.Lock()

    @contextmanager
    def checkout(self, driver, details, read_only):
        key = fingerprint(details, read_only)
        self._reserve(key[0], _cap(details))  # fails fast with 503 if this connection is already at its cap
        try:
            session = self._acquire(key)
            if session is None:
                from . import secretrefs
                session = Session(driver.connect(details, read_only), driver, secretrefs.credential_expiry(details))
        except BaseException:
            self._unreserve(key[0])  # never acquired a session - give the slot straight back
            raise
        try:
            yield session
        except BaseException:
            session.close()  # after an error its state is unknown - never reuse it
            raise
        finally:
            self._unreserve(key[0])
        self._release(key, session)

    # ---- internals ------------------------------------------------------------------

    def _reserve(self, conn_hash, cap):
        """Take a concurrency slot for this connection, or refuse when it is already at its cap. A read-only and a
        read-write checkout of the same connection share the count: the cap is on sockets to that database."""
        with self._lock:
            in_use = self._active_by_conn.get(conn_hash, 0)
            if cap is not None and in_use >= cap:
                raise ApiError(f'This connection is at its limit of {cap} concurrent '
                               f'{"query" if cap == 1 else "queries"} (max_connections); try again shortly', 503,
                               code='pool_exhausted', retry_after=1)
            self._active += 1
            self._active_by_conn[conn_hash] = in_use + 1

    def _unreserve(self, conn_hash):
        with self._lock:
            self._active -= 1
            remaining = self._active_by_conn.get(conn_hash, 0) - 1
            if remaining > 0:
                self._active_by_conn[conn_hash] = remaining
            else:
                self._active_by_conn.pop(conn_hash, None)

    def _acquire(self, key):
        while True:
            with self._lock:
                queue = self._idle.get(key)
                if not queue:
                    return None
                session = queue.pop()  # most recently used first, so spare connections age out
                if not queue:
                    del self._idle[key]
            idle_for = time.monotonic() - session.idle_since
            if idle_for > config.pool_idle_timeout() or session.expired():
                session.close()  # idle too long - or its credentials' lease is about to end
                continue
            if idle_for > VALIDATE_AFTER:
                try:
                    alive = session.driver.is_alive(session)
                except Exception:
                    alive = False
                if not alive:
                    log.info('Discarding a dead pooled connection')
                    session.close()
                    continue
            return session

    def _release(self, key, session):
        try:
            session.driver.reset(session)  # ends the transaction so the next user sees fresh data
        except Exception:
            log.debug('Could not reset a connection; closing it', exc_info=True)
            session.close()
            return
        session.idle_since = time.monotonic()
        surplus = []
        with self._lock:
            queue = self._idle.setdefault(key, deque())
            queue.append(session)
            while len(queue) > config.pool_size():
                surplus.append(queue.popleft())
            surplus.extend(self._expired_locked())
        for old in surplus:
            old.close()

    def _expired_locked(self):
        """Remove and return idle sessions past the idle timeout, across every key (caller holds the lock)."""
        now = time.monotonic()
        cutoff = now - config.pool_idle_timeout()
        expired = []
        for key in list(self._idle):
            queue = self._idle[key]
            while queue and queue[0].idle_since < cutoff:
                expired.append(queue.popleft())
            leased = [s for s in queue if s.expired(now)]  # its credentials' lease about to end, however recently used
            for session in leased:
                queue.remove(session)
            expired.extend(leased)
            if not queue:
                del self._idle[key]
        return expired

    # ---- housekeeping ---------------------------------------------------------------

    def idle_count(self):
        with self._lock:
            return sum(len(q) for q in self._idle.values())

    def active_count(self):
        """Connections checked out right now - across every distinct connection, like idle_count(). A total for
        observability; the per-connection cap (max_connections) is counted separately in _active_by_conn."""
        with self._lock:
            return self._active

    def close_all(self):
        with self._lock:
            sessions = [s for queue in self._idle.values() for s in queue]
            self._idle.clear()
        for session in sessions:
            session.close()


_default = ConnectionPool()
atexit.register(_default.close_all)


def close_pooled_connections():
    """Close every idle connection in the shared pool (also runs at interpreter exit)."""
    _default.close_all()


def get_pool():
    """The shared pool, or None when pooling is disabled (QUERYAPIGATE_POOL_SIZE=0)."""
    return _default if config.pool_size() > 0 else None
