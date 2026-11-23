"""Small random bundle for tests and the Docker smoke check (numpy only)."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import numpy as np

from hybrid_recsys.serving.bundle import export_bundle

FIXTURE_STORE_ID = 1
FIXTURE_ITEM_IDS = tuple(range(101, 113))
FIXTURE_USER_IDS = (1, 2, 3, 4, 5)


def fixture_state(
    num_users: int, num_items: int, *, dim: int = 8, hidden: int = 16, text: int = 4, seed: int = 7
) -> dict[str, Any]:
    rng = np.random.default_rng(seed)

    def normal(*shape: int) -> Any:
        return rng.normal(0.0, 0.5, size=shape).astype(np.float32)

    return {
        "user_embedding.weight": normal(num_users, dim),
        "item_embedding.weight": normal(num_items, dim),
        "category_embedding.weight": normal(3, 2),
        "frozen_text_embeddings": normal(num_items, text),
        "frozen_category_ids": rng.integers(0, 3, size=num_items).astype(np.int64),
        "item_tower.0.weight": normal(hidden, dim + text + 2),
        "item_tower.0.bias": normal(hidden),
        "item_tower.2.weight": normal(dim, hidden),
        "item_tower.2.bias": normal(dim),
        "user_tower.0.weight": normal(hidden, 2 * dim),
        "user_tower.0.bias": normal(hidden),
        "user_tower.2.weight": normal(dim, hidden),
        "user_tower.2.bias": normal(dim),
    }


def write_rules(root: Path, num_items: int, pairs: dict[int, list[tuple[int, float]]]) -> Path:
    """Write a pair-rule table (CSR over antecedents) in the materialized file layout."""
    root.mkdir(parents=True)
    offsets = np.zeros(num_items + 1, dtype=np.int64)
    candidates: list[int] = []
    confidences: list[float] = []
    for item in range(num_items):
        for right, confidence in sorted(pairs.get(item, [])):
            candidates.append(right)
            confidences.append(confidence)
        offsets[item + 1] = len(candidates)
    np.save(root / "rule_offsets.npy", offsets)
    np.save(root / "candidate_ids.npy", np.asarray(candidates, dtype=np.int64))
    np.save(root / "confidences.npy", np.asarray(confidences, dtype=np.float32))
    manifest = {"schema_version": "fixture-pair-rules", "num_items": num_items}
    (root / "manifest.json").write_text(json.dumps(manifest), encoding="utf-8")
    return root


def write_fixture_bundle(out: Path, *, rule_weight_lambda: float = 0.5) -> dict[str, Any]:
    out = Path(out)
    num_items, num_users = len(FIXTURE_ITEM_IDS), len(FIXTURE_USER_IDS)
    rules = write_rules(
        out.parent / f"{out.name}-rules",
        num_items,
        {0: [(1, 0.6), (2, 0.2)], 3: [(4, 0.9)], 5: [(0, 0.3), (6, 0.5)]},
    )
    histories = [[0, 3], [5], [], [1, 2, 7], [10]]
    return export_bundle(
        fixture_state(num_users, num_items),
        raw_item_ids=FIXTURE_ITEM_IDS,
        raw_user_ids=FIXTURE_USER_IDS,
        histories=histories,
        rules_root=rules,
        store_id=FIXTURE_STORE_ID,
        rule_weight_lambda=rule_weight_lambda,
        out=out,
        model_version="fixture",
        source={"kind": "fixture"},
    )
