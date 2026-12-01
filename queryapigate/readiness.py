"""Readiness (`GET /ready`): whether this process can serve right now - for a load balancer or Kubernetes'
readinessProbe, where `/health` stays the liveness check (the process answers at all).

- **The metadata store** is a hard dependency: every call reads a key, a query or a connection from it. When it doesn't
  answer, the check fails with 503 and the instance is taken out of rotation until it does.
- **Redis** (QUERYAPIGATE_REDIS_URL), when set, is reported but never fails the check: rate limits, quotas and
  concurrency fall back to counting per instance and the cache to a miss, so an instance without Redis still serves.
  Failing every instance's readiness at once when Redis goes down would turn a degraded service into an outage.

Open to anyone, as `/health` is - so it says which check failed, never why (an error can name a host). The answer is
reused for a second, so probes sent in a burst, or by someone polling it, cost the store one query a second.
"""
import logging
import threading
import time

from . import config, db

log = logging.getLogger('queryapigate')

REUSE_SECONDS = 1.0
_lock = threading.Lock()
_last: tuple[float, dict] | None = None
_redis_clients: dict = {}


def _store_ok():
    try:
        db.connection().execute('SELECT 1').fetchone()
        return True
    except Exception as error:  # noqa: BLE001 - any failure is "not ready"; what it was goes to the log
        log.warning('Readiness: the metadata store did not answer: %s', error)
        try:
            db.connection().close()  # reopened by the next call (db.connection() checks `closed`)
        except Exception:  # noqa: BLE001 - already unusable
            pass
        return False


def _redis_ok(url):
    try:
        client = _redis_clients.get(url)
        if client is None:
            import redis
            client = _redis_clients[url] = redis.Redis.from_url(url, socket_timeout=0.5, socket_connect_timeout=0.5)
        client.ping()
        return True
    except Exception as error:  # noqa: BLE001
        log.warning('Readiness: Redis did not answer: %s', error)
        return False


def check():
    """(HTTP status, body): 200 `ready`, 200 `degraded` (a soft dependency is down), or 503 `not_ready`."""
    global _last
    now = time.monotonic()
    with _lock:
        if _last is not None and now - _last[0] < REUSE_SECONDS:
            return _last[1]['status_code'], _last[1]['body']
    checks = {'metadata_store': 'ok' if _store_ok() else 'failed'}
    redis_url = config.redis_url()
    if redis_url:
        checks['redis'] = 'ok' if _redis_ok(redis_url) else 'failed'
    if checks['metadata_store'] != 'ok':
        status, code = 'not_ready', 503
    elif 'failed' in checks.values():
        status, code = 'degraded', 200
    else:
        status, code = 'ready', 200
    answer = {'status_code': code, 'body': {'status': status, 'checks': checks}}
    with _lock:
        _last = (time.monotonic(), answer)
    return code, answer['body']


def forget():
    """Drop the reused answer (tests)."""
    global _last
    with _lock:
        _last = None
