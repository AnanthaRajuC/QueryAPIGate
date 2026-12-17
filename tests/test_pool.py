"""Tests for pool.py's active/idle connection tracking, the plumbing behind the admin UI's real-time
connection-pool panel (queryapigate_pool_active_connections / queryapigate_pool_idle_connections)."""
import threading
import unittest

from queryapigate.errors import ApiError
from queryapigate.pool import ConnectionPool


class FakeConn:
    def __init__(self):
        self.closed = False

    def close(self):
        self.closed = True


class FakeDriver:
    """A minimal driver: connect() hands out a fresh FakeConn every time, close()/reset() do nothing real."""

    def __init__(self):
        self.connects = 0

    def connect(self, details, read_only):
        self.connects += 1
        return FakeConn()

    def is_alive(self, session):
        return True

    def reset(self, session):
        pass

    def close(self, session):
        session.conn.close()


class ActiveCountTests(unittest.TestCase):
    def setUp(self):
        self.pool = ConnectionPool()
        self.driver = FakeDriver()

    def test_zero_when_nothing_is_checked_out(self):
        self.assertEqual(self.pool.active_count(), 0)

    def test_one_while_a_single_checkout_is_in_flight(self):
        with self.pool.checkout(self.driver, {}, False) as session:
            self.assertIsNotNone(session)
            self.assertEqual(self.pool.active_count(), 1)
        self.assertEqual(self.pool.active_count(), 0)

    def test_drops_back_to_zero_after_a_normal_release(self):
        with self.pool.checkout(self.driver, {}, False):
            pass
        self.assertEqual(self.pool.active_count(), 0)
        self.assertEqual(self.pool.idle_count(), 1)  # released, not lost - it's sitting idle now

    def test_drops_back_to_zero_even_when_the_body_raises(self):
        with self.assertRaises(ValueError):
            with self.pool.checkout(self.driver, {}, False):
                raise ValueError('boom')
        self.assertEqual(self.pool.active_count(), 0)
        self.assertEqual(self.pool.idle_count(), 0)  # a session that saw an error is closed, never pooled

    def test_counts_several_concurrent_checkouts_on_the_same_key(self):
        entered = threading.Barrier(4)  # 3 worker threads + this one, all synchronized before the read below
        release = threading.Event()
        seen_during = []

        def hold():
            with self.pool.checkout(self.driver, {}, False):
                entered.wait(timeout=5)
                release.wait(timeout=5)

        threads = [threading.Thread(target=hold) for _ in range(3)]
        for t in threads:
            t.start()
        entered.wait(timeout=5)
        seen_during.append(self.pool.active_count())
        release.set()
        for t in threads:
            t.join(timeout=5)

        self.assertEqual(seen_during, [3])
        self.assertEqual(self.pool.active_count(), 0)

    def test_idle_and_active_are_independent_figures(self):
        """A connection already idle in the pool, checked out again, is active - not idle - for as long as
        it's held; idle_count() and active_count() never double-count the same physical connection."""
        with self.pool.checkout(self.driver, {}, False):
            pass  # one connection now idle
        self.assertEqual(self.pool.idle_count(), 1)
        self.assertEqual(self.pool.active_count(), 0)
        with self.pool.checkout(self.driver, {}, False):
            self.assertEqual(self.pool.idle_count(), 0)  # reused, not idle anymore
            self.assertEqual(self.pool.active_count(), 1)
        self.assertEqual(self.driver.connects, 1)  # the second checkout reused it - never opened a new one


class MaxConnectionsTests(unittest.TestCase):
    """F-03: a connection's max_connections caps how many of it may be checked out at once; over the cap,
    checkout() fails fast with 503 pool_exhausted instead of opening another socket."""

    def setUp(self):
        self.pool = ConnectionPool()
        self.driver = FakeDriver()

    def test_no_cap_when_max_connections_is_unset(self):
        held = [self.pool.checkout(self.driver, {}, False) for _ in range(5)]
        for cm in held:
            cm.__enter__()
        self.assertEqual(self.pool.active_count(), 5)
        for cm in held:
            cm.__exit__(None, None, None)

    def test_refuses_over_the_cap_and_frees_the_slot_on_release(self):
        details = {'host': 'db', 'max_connections': 2}
        a = self.pool.checkout(self.driver, details, False)
        b = self.pool.checkout(self.driver, details, False)
        a.__enter__()
        b.__enter__()
        self.assertEqual(self.pool.active_count(), 2)
        with self.assertRaises(ApiError) as caught:
            with self.pool.checkout(self.driver, details, False):
                pass
        self.assertEqual((caught.exception.status, caught.exception.code), (503, 'pool_exhausted'))
        self.assertEqual(self.driver.connects, 2)  # the refused checkout never opened a third socket
        a.__exit__(None, None, None)  # free one slot
        with self.pool.checkout(self.driver, details, False):  # now there is room again
            self.assertEqual(self.pool.active_count(), 2)
        b.__exit__(None, None, None)
        self.assertEqual(self.pool.active_count(), 0)

    def test_read_only_and_read_write_share_one_connections_cap(self):
        details = {'host': 'db', 'max_connections': 1}
        ro = self.pool.checkout(self.driver, details, True)
        ro.__enter__()
        with self.assertRaises(ApiError) as caught:
            with self.pool.checkout(self.driver, details, False):  # the write slot is the same connection's slot
                pass
        self.assertEqual(caught.exception.code, 'pool_exhausted')
        ro.__exit__(None, None, None)

    def test_different_connections_have_separate_caps(self):
        one = {'host': 'one', 'max_connections': 1}
        two = {'host': 'two', 'max_connections': 1}
        a = self.pool.checkout(self.driver, one, False)
        a.__enter__()
        with self.pool.checkout(self.driver, two, False):  # a different connection, its own slot
            self.assertEqual(self.pool.active_count(), 2)
        a.__exit__(None, None, None)

    def test_a_raising_body_frees_the_slot(self):
        details = {'host': 'db', 'max_connections': 1}
        with self.assertRaises(ValueError):
            with self.pool.checkout(self.driver, details, False):
                raise ValueError('boom')
        with self.pool.checkout(self.driver, details, False):  # the cap recovered after the error
            self.assertEqual(self.pool.active_count(), 1)


if __name__ == '__main__':
    unittest.main()
