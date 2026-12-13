"""Purchase history at request time: order DB (read-only) first, bundle history as fallback."""

from __future__ import annotations

import logging
import os
import threading
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any, Protocol
from urllib.parse import parse_qs, urlparse

logger = logging.getLogger(__name__)

HISTORY_SQL = """
SELECT DISTINCT d.product_id
FROM sale_order o
JOIN sale_order_detail d ON d.order_id = o.id
WHERE o.store_id = %s AND o.customer_id = %s
  AND o.status = 'delivered' AND o.payment_status = 'paid'
  AND o.benchmark_kind IS DISTINCT FROM 'semantic_trap'
  AND d.product_id IS NOT NULL
LIMIT 2000
"""
LOCAL_HOSTS = {"localhost", "127.0.0.1", "::1", "host.docker.internal", ""}


@dataclass(frozen=True)
class History:
    product_ids: tuple[int, ...]
    source: str  # "order_db" | "order_db_cache" | "bundle" | "none"


class HistorySource(Protocol):
    def fetch(self, store_id: int, user_id: int) -> tuple[int, ...] | None:
        """Return the product ids, or None when the source is unavailable."""


class TtlCache:
    def __init__(self, ttl_seconds: float, max_entries: int, clock: Callable[[], float]) -> None:
        self.ttl, self.max_entries, self.clock = ttl_seconds, max_entries, clock
        self._data: OrderedDict[tuple[int, int], tuple[float, tuple[int, ...]]] = OrderedDict()
        self._lock = threading.Lock()

    def get(self, key: tuple[int, int]) -> tuple[int, ...] | None:
        with self._lock:
            entry = self._data.get(key)
            if entry is None or entry[0] < self.clock():
                self._data.pop(key, None)
                return None
            self._data.move_to_end(key)
            return entry[1]

    def put(self, key: tuple[int, int], value: tuple[int, ...]) -> None:
        with self._lock:
            self._data[key] = (self.clock() + self.ttl, value)
            self._data.move_to_end(key)
            while len(self._data) > self.max_entries:
                self._data.popitem(last=False)


def connection_kwargs(url: str, timeout_ms: int) -> dict[str, Any]:
    """libpq options: read-only session, statement timeout, TLS off localhost.

    With a CA file (``ORDER_DATABASE_SSLROOTCERT``, e.g. the Supabase root certificate) the
    server certificate is verified (``verify-full``); without one the link is only encrypted
    (``require``), because managed Postgres poolers sign with their own CA.
    """
    parsed = urlparse(url)
    query = parse_qs(parsed.query)
    kwargs: dict[str, Any] = {
        "connect_timeout": 2,
        "options": f"-c statement_timeout={int(timeout_ms)} -c default_transaction_read_only=on",
        "autocommit": True,
    }
    if "sslmode" not in query and (parsed.hostname or "") not in LOCAL_HOSTS:
        root_cert = os.environ.get("ORDER_DATABASE_SSLROOTCERT")
        if root_cert:
            kwargs["sslmode"], kwargs["sslrootcert"] = "verify-full", root_cert
        else:
            kwargs["sslmode"] = "require"
            logger.warning("ORDER_DATABASE_SSLROOTCERT not set: TLS without certificate check")
    return kwargs


class PostgresSource:
    """One shared connection, (re)connected in the background so requests never wait on it."""

    def __init__(self, url: str, timeout_ms: int = 100, retry_seconds: float = 30.0) -> None:
        self.url, self.timeout_ms, self.retry_seconds = url, timeout_ms, retry_seconds
        self._conn: Any = None
        self._lock = threading.Lock()
        self._connecting = False
        self._next_attempt = 0.0

    def _connect(self) -> None:
        try:
            import psycopg

            conn = psycopg.connect(self.url, **connection_kwargs(self.url, self.timeout_ms))
            conn.read_only = True
            with self._lock:
                self._conn = conn
            logger.info("order history database connected")
        except Exception as error:
            logger.warning("order history database unavailable: %s", error)
            self._next_attempt = time.monotonic() + self.retry_seconds
        finally:
            self._connecting = False

    def start(self) -> None:
        if self._conn is None and not self._connecting and time.monotonic() >= self._next_attempt:
            self._connecting = True
            threading.Thread(target=self._connect, daemon=True).start()

    def fetch(self, store_id: int, user_id: int) -> tuple[int, ...] | None:
        conn = self._conn
        if conn is None:
            self.start()
            return None
        try:
            with self._lock, conn.cursor() as cursor:
                cursor.execute(HISTORY_SQL, (store_id, user_id))
                return tuple(int(row[0]) for row in cursor.fetchall())
        except Exception as error:
            logger.warning("order history query failed: %s", error)
            with self._lock:
                self._conn = None
            try:
                conn.close()
            except Exception:
                pass
            self._next_attempt = time.monotonic() + 1.0
            return None

    def close(self) -> None:
        conn, self._conn = self._conn, None
        if conn is not None:
            conn.close()


class OrderHistoryProvider:
    def __init__(
        self,
        source: HistorySource | None,
        fallback: Callable[[int], tuple[int, ...] | None],
        *,
        ttl_seconds: float = 300.0,
        max_entries: int = 10_000,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.source, self.fallback = source, fallback
        self.cache = TtlCache(ttl_seconds, max_entries, clock)

    def get(self, store_id: int, user_id: int | None) -> History:
        if user_id is None:
            return History((), "none")
        if self.source is not None:
            key = (store_id, user_id)
            cached = self.cache.get(key)
            if cached is not None:
                return History(cached, "order_db_cache")
            fetched = self.source.fetch(store_id, user_id)
            if fetched is not None:
                self.cache.put(key, fetched)
                return History(fetched, "order_db")
        bundled = self.fallback(user_id)
        if bundled is None:
            return History((), "none")
        return History(bundled, "bundle")
