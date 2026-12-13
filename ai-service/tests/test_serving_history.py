from __future__ import annotations

import pytest

from hybrid_recsys.serving.history import (
    HISTORY_SQL,
    OrderHistoryProvider,
    PostgresSource,
    connection_kwargs,
)


class FakeSource:
    def __init__(self, value: tuple[int, ...] | None) -> None:
        self.value, self.calls = value, 0

    def fetch(self, store_id: int, user_id: int) -> tuple[int, ...] | None:
        self.calls += 1
        return self.value


def test_db_result_is_cached_until_ttl() -> None:
    now = [0.0]
    source = FakeSource((1, 2))
    provider = OrderHistoryProvider(source, lambda _: (9,), ttl_seconds=10, clock=lambda: now[0])
    assert provider.get(1, 5).source == "order_db"
    assert provider.get(1, 5).source == "order_db_cache"
    now[0] = 11.0
    assert provider.get(1, 5).source == "order_db"
    assert source.calls == 2


def test_db_failure_falls_back_to_bundle() -> None:
    history = OrderHistoryProvider(FakeSource(None), lambda _: (9,)).get(1, 5)
    assert history.source == "bundle"
    assert history.product_ids == (9,)


def test_no_db_and_unknown_user_gives_empty_history() -> None:
    provider = OrderHistoryProvider(None, lambda _: None)
    assert provider.get(1, 5).source == "none"
    assert provider.get(1, None).source == "none"


def test_remote_hosts_use_tls(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.delenv("ORDER_DATABASE_SSLROOTCERT", raising=False)
    assert connection_kwargs("postgresql://u:p@db.example.com/x", 100)["sslmode"] == "require"
    monkeypatch.setenv("ORDER_DATABASE_SSLROOTCERT", "/certs/ca.crt")
    remote = connection_kwargs("postgresql://u:p@db.example.com:5432/x", 100)
    assert remote["sslmode"] == "verify-full"
    assert remote["sslrootcert"] == "/certs/ca.crt"
    assert "statement_timeout=100" in remote["options"]
    assert "default_transaction_read_only=on" in remote["options"]
    assert "sslmode" not in connection_kwargs("postgresql://u:p@localhost/x", 100)
    assert "sslmode" not in connection_kwargs("postgresql://u:p@host.docker.internal:5432/x", 100)
    assert "sslmode" not in connection_kwargs("postgresql://u:p@h/x?sslmode=require", 100)


def test_unreachable_database_never_blocks_a_request() -> None:
    source = PostgresSource("postgresql://u:p@127.0.0.1:1/x", retry_seconds=60)
    assert source.fetch(1, 5) is None


def test_history_sql_excludes_semantic_trap() -> None:
    assert "IS DISTINCT FROM 'semantic_trap'" in HISTORY_SQL

    executed: list[tuple[str, tuple[int, int]]] = []

    class FakeCursor:
        def __enter__(self) -> FakeCursor:
            return self

        def __exit__(self, *_: object) -> None:
            return None

        def execute(self, sql: str, params: tuple[int, int]) -> None:
            executed.append((sql, params))

        def fetchall(self) -> list[tuple[int]]:
            return [(2081,), (2130,)]

    class FakeConn:
        def cursor(self) -> FakeCursor:
            return FakeCursor()

    source = PostgresSource("postgresql://u:p@127.0.0.1:5432/order_db")
    source._conn = FakeConn()
    assert source.fetch(1, 601) == (2081, 2130)
    assert executed and executed[0][1] == (1, 601)
    assert "IS DISTINCT FROM 'semantic_trap'" in executed[0][0]
