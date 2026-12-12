"""Read-only order/catalog loaders, local-DB guard, and complete ISO week slicing."""

from __future__ import annotations

import logging
import threading
import time
from collections import defaultdict
from collections.abc import Callable
from dataclasses import dataclass
from datetime import UTC, date, datetime, timedelta
from typing import Any
from urllib.parse import urlparse

import numpy as np
from numpy.typing import NDArray

from hybrid_recsys.serving.history import connection_kwargs

logger = logging.getLogger(__name__)

LOCAL_INSIGHTS_HOSTS = frozenset({"localhost", "127.0.0.1", "::1", "host.docker.internal"})
POSTGRES_SCHEMES = frozenset({"postgres", "postgresql"})


@dataclass(frozen=True)
class CategoryInfo:
    category_id: int
    name: str


@dataclass(frozen=True)
class ProductInfo:
    product_id: int
    category_id: int
    category_name: str
    name: str
    unit_price: float
    is_active: bool = True


@dataclass(frozen=True)
class OrderLine:
    order_id: int
    order_day: date
    product_id: int
    quantity: int
    benchmark_kind: str | None = "organic"


@dataclass(frozen=True)
class InsightsSnapshot:
    store_id: int
    categories: dict[int, CategoryInfo]
    products: dict[int, ProductInfo]
    order_lines: tuple[OrderLine, ...]
    excluded_trap_orders: int = 0
    excluded_non_organic_orders: int = 0


@dataclass(frozen=True)
class WindowMeta:
    as_of_sales: str
    first_complete_week: str
    last_complete_week: str
    complete_weeks: tuple[str, ...]
    dropped_weeks: tuple[str, ...]
    organic_orders: int
    excluded_trap_orders: int
    source_note: str

    def to_dict(self) -> dict[str, Any]:
        return {
            "as_of_sales": self.as_of_sales,
            "first_complete_week": self.first_complete_week,
            "last_complete_week": self.last_complete_week,
            "complete_weeks": list(self.complete_weeks),
            "dropped_weeks": list(self.dropped_weeks),
            "organic_orders": self.organic_orders,
            "excluded_trap_orders": self.excluded_trap_orders,
            "source_note": self.source_note,
        }


@dataclass(frozen=True)
class WeeklySalesData:
    window_meta: WindowMeta
    week_starts: tuple[date, ...]
    category_ids: tuple[int, ...]
    category_names: dict[int, str]
    category_matrix: NDArray[np.float64]  # shape (num_categories, num_weeks)
    product_ids: tuple[int, ...]
    product_matrix: NDArray[np.float64]  # shape (num_products, num_weeks)
    products_by_category: dict[int, tuple[int, ...]]
    product_info: dict[int, ProductInfo]
    organic_baskets: tuple[tuple[int, ...], ...]


def validate_local_db_url(env_name: str, raw_url: str | None) -> str:
    """Validate that ``raw_url`` is a Postgres URL pointing only to a local host."""
    if not raw_url or not isinstance(raw_url, str) or not raw_url.strip():
        raise ValueError(f"{env_name} must be a non-empty local Postgres connection URL")
    cleaned = raw_url.strip()
    parsed = urlparse(cleaned)
    scheme = parsed.scheme.lower()
    if scheme not in POSTGRES_SCHEMES:
        raise ValueError(f"{env_name} must use postgresql:// or postgres:// scheme, got {scheme!r}")
    host = (parsed.hostname or "").lower()
    if host not in LOCAL_INSIGHTS_HOSTS:
        raise ValueError(
            f"Refusing non-local database host {host!r} for {env_name}; "
            f"allowed hosts: {sorted(LOCAL_INSIGHTS_HOSTS)}"
        )
    if not parsed.path.strip("/"):
        raise ValueError(f"{env_name} must specify a database name")
    return cleaned


def _coerce_day(value: date | datetime) -> date:
    if isinstance(value, datetime):
        if value.tzinfo is not None:
            return value.astimezone(UTC).date()
        return value.date()
    return value


def _week_monday(day: date) -> date:
    return day - timedelta(days=day.weekday())


def build_weekly_matrix(snapshot: InsightsSnapshot, *, max_weeks: int = 26) -> WeeklySalesData:
    """Aggregate organic order lines into complete Monday-Sunday ISO weeks anchored at data max."""
    if max_weeks < 1:
        raise ValueError("max_weeks must be >= 1")

    organic_lines = [line for line in snapshot.order_lines if line.benchmark_kind == "organic"]
    if not organic_lines:
        raise ValueError("insights snapshot contains no organic delivered+paid orders")

    days = [_coerce_day(line.order_day) for line in organic_lines]
    min_day = min(days)
    max_day = max(days)

    first_monday = _week_monday(min_day)
    last_monday = _week_monday(max_day)

    all_mondays: list[date] = []
    cursor = first_monday
    while cursor <= last_monday:
        all_mondays.append(cursor)
        cursor += timedelta(days=7)

    dropped: list[date] = []
    complete: list[date] = []
    for week_start in all_mondays:
        week_end = week_start + timedelta(days=6)
        if min_day > week_start or max_day < week_end:
            dropped.append(week_start)
        else:
            complete.append(week_start)

    if not complete:
        raise ValueError(
            f"no complete Monday-Sunday organic weeks found between {min_day} and {max_day}"
        )

    if len(complete) > max_weeks:
        complete = complete[-max_weeks:]

    week_index = {wk: idx for idx, wk in enumerate(complete)}
    num_weeks = len(complete)

    category_ids = tuple(sorted(snapshot.categories))
    cat_index = {cid: idx for idx, cid in enumerate(category_ids)}
    category_names = {cid: snapshot.categories[cid].name for cid in category_ids}

    active_products = {
        pid: info
        for pid, info in snapshot.products.items()
        if info.is_active and info.category_id in cat_index
    }
    product_ids = tuple(sorted(active_products))
    prod_index = {pid: idx for idx, pid in enumerate(product_ids)}

    by_cat_lists: dict[int, list[int]] = defaultdict(list)
    for pid in product_ids:
        by_cat_lists[active_products[pid].category_id].append(pid)
    products_by_category = {cid: tuple(sorted(by_cat_lists[cid])) for cid in category_ids}

    cat_matrix = np.zeros((len(category_ids), num_weeks), dtype=np.float64)
    prod_matrix = np.zeros((len(product_ids), num_weeks), dtype=np.float64)

    order_baskets_map: dict[int, set[int]] = defaultdict(set)
    organic_order_ids: set[int] = set()

    for line, day in zip(organic_lines, days, strict=True):
        organic_order_ids.add(int(line.order_id))
        order_baskets_map[int(line.order_id)].add(int(line.product_id))
        wk_idx = week_index.get(_week_monday(day))
        if wk_idx is None:
            continue
        pinfo = active_products.get(line.product_id) or snapshot.products.get(line.product_id)
        if pinfo is None:
            continue
        c_idx = cat_index.get(pinfo.category_id)
        if c_idx is not None:
            cat_matrix[c_idx, wk_idx] += float(line.quantity)
        p_idx = prod_index.get(line.product_id)
        if p_idx is not None:
            prod_matrix[p_idx, wk_idx] += float(line.quantity)

    baskets = tuple(tuple(sorted(items)) for _, items in sorted(order_baskets_map.items()) if items)

    complete_iso = tuple(wk.isoformat() for wk in complete)
    dropped_iso = tuple(wk.isoformat() for wk in dropped)
    source_note = (
        f"Dữ liệu benchmark organic (TRAIN) đến {max_day.isoformat()}; "
        f"đã loại {snapshot.excluded_trap_orders} đơn semantic_trap và đơn demo."
    )
    meta = WindowMeta(
        as_of_sales=max_day.isoformat(),
        first_complete_week=complete_iso[0],
        last_complete_week=complete_iso[-1],
        complete_weeks=complete_iso,
        dropped_weeks=dropped_iso,
        organic_orders=len(organic_order_ids),
        excluded_trap_orders=snapshot.excluded_trap_orders,
        source_note=source_note,
    )

    return WeeklySalesData(
        window_meta=meta,
        week_starts=tuple(complete),
        category_ids=category_ids,
        category_names=category_names,
        category_matrix=cat_matrix,
        product_ids=product_ids,
        product_matrix=prod_matrix,
        products_by_category=products_by_category,
        product_info=active_products,
        organic_baskets=baskets,
    )


class PostgresInsightsLoader:
    """Read-only loader reading organic TRAIN orders from order_db and catalog metadata."""

    ORDER_LINES_SQL = """
    SELECT
        o.id AS order_id,
        (o.order_date AT TIME ZONE 'UTC')::date AS order_day,
        d.product_id,
        d.quantity,
        o.benchmark_kind
    FROM sale_order o
    JOIN sale_order_detail d ON d.order_id = o.id
    WHERE o.store_id = %s
      AND o.status = 'delivered'
      AND o.payment_status = 'paid'
      AND o.benchmark_kind = 'organic'
      AND d.product_id IS NOT NULL
    ORDER BY o.id, d.id
    """

    EXCLUDED_COUNTS_SQL = """
    SELECT
        COUNT(*) FILTER (WHERE benchmark_kind = 'semantic_trap')::bigint AS trap_orders,
        COUNT(*) FILTER (
            WHERE benchmark_kind IS NULL OR benchmark_kind <> 'organic'
        )::bigint AS non_organic_orders
    FROM sale_order
    WHERE store_id = %s
      AND status = 'delivered'
      AND payment_status = 'paid'
    """

    CATEGORIES_SQL = "SELECT id, name FROM category ORDER BY id"

    PRODUCTS_SQL = """
    SELECT
        p.id,
        p.category_id,
        COALESCE(c.name, 'Uncategorized') AS category_name,
        p.name,
        p.unit_price,
        p.is_active
    FROM product p
    LEFT JOIN category c ON c.id = p.category_id
    ORDER BY p.id
    """

    def __init__(
        self,
        order_db_url: str,
        catalog_db_url: str,
        *,
        timeout_ms: int = 5000,
    ) -> None:
        self.order_db_url = validate_local_db_url("INSIGHTS_DB_URL", order_db_url)
        self.catalog_db_url = validate_local_db_url("INSIGHTS_CATALOG_DB_URL", catalog_db_url)
        self.timeout_ms = timeout_ms

    def load(self, store_id: int) -> InsightsSnapshot:
        if store_id <= 0:
            raise ValueError("store_id must be positive")
        import psycopg

        categories: dict[int, CategoryInfo] = {}
        products: dict[int, ProductInfo] = {}
        with psycopg.connect(
            self.catalog_db_url, **connection_kwargs(self.catalog_db_url, self.timeout_ms)
        ) as cconn:
            cconn.read_only = True
            with cconn.cursor() as cur:
                cur.execute(self.CATEGORIES_SQL)
                for cid, cname in cur.fetchall():
                    categories[int(cid)] = CategoryInfo(category_id=int(cid), name=str(cname))
                cur.execute(self.PRODUCTS_SQL)
                for pid, cid, cname, pname, price, active in cur.fetchall():
                    products[int(pid)] = ProductInfo(
                        product_id=int(pid),
                        category_id=int(cid),
                        category_name=str(cname),
                        name=str(pname),
                        unit_price=float(price or 0.0),
                        is_active=bool(active),
                    )

        lines: list[OrderLine] = []
        trap_orders = 0
        non_organic_orders = 0
        with psycopg.connect(
            self.order_db_url, **connection_kwargs(self.order_db_url, self.timeout_ms)
        ) as oconn:
            oconn.read_only = True
            with oconn.cursor() as cur:
                cur.execute(self.EXCLUDED_COUNTS_SQL, (store_id,))
                counts_row = cur.fetchone()
                if counts_row is not None:
                    trap_orders = int(counts_row[0] or 0)
                    non_organic_orders = int(counts_row[1] or 0)
                cur.execute(self.ORDER_LINES_SQL, (store_id,))
                for oid, oday, pid, qty, bkind in cur.fetchall():
                    lines.append(
                        OrderLine(
                            order_id=int(oid),
                            order_day=_coerce_day(oday),
                            product_id=int(pid),
                            quantity=int(qty),
                            benchmark_kind=str(bkind) if bkind is not None else None,
                        )
                    )

        return InsightsSnapshot(
            store_id=store_id,
            categories=categories,
            products=products,
            order_lines=tuple(lines),
            excluded_trap_orders=trap_orders,
            excluded_non_organic_orders=non_organic_orders,
        )


class InsightsCache:
    """Thread-safe 10-minute in-memory TTL cache for insights payloads."""

    def __init__(
        self,
        ttl_seconds: float = 600.0,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self.ttl_seconds = float(ttl_seconds)
        self.clock = clock
        self._entries: dict[tuple[str, int], tuple[float, Any]] = {}
        self._lock = threading.Lock()

    def get(self, key: str, store_id: int) -> Any | None:
        with self._lock:
            hit = self._entries.get((key, store_id))
            if hit is None or hit[0] <= self.clock():
                self._entries.pop((key, store_id), None)
                return None
            return hit[1]

    def put(self, key: str, store_id: int, value: Any) -> None:
        with self._lock:
            self._entries[(key, store_id)] = (self.clock() + self.ttl_seconds, value)

    def clear(self) -> None:
        with self._lock:
            self._entries.clear()
