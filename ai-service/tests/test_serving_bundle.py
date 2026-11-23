from __future__ import annotations

import hashlib
import json
from pathlib import Path

import numpy as np
import pytest

from hybrid_recsys.errors import IntegrityError
from hybrid_recsys.serving.bundle import export_bundle, verify_bundle
from hybrid_recsys.serving.fixture import write_fixture_bundle, write_rules
from hybrid_recsys.serving.runtime import HybridRuntime


def _sha(label: str) -> str:
    return hashlib.sha256(label.encode()).hexdigest()


def test_fixture_bundle_verifies_and_detects_tampering(tmp_path: Path) -> None:
    manifest = write_fixture_bundle(tmp_path / "bundle")
    arrays = verify_bundle(tmp_path / "bundle")
    assert arrays.manifest["bundle_id"] == manifest["bundle_id"]
    assert arrays.raw_item_ids[0] == 101
    np.save(tmp_path / "bundle" / "item_vectors.npy", arrays.item_vectors * 2)
    with pytest.raises(IntegrityError):
        verify_bundle(tmp_path / "bundle")


def test_export_refuses_existing_directory(tmp_path: Path) -> None:
    (tmp_path / "bundle").mkdir()
    with pytest.raises(IntegrityError):
        write_fixture_bundle(tmp_path / "bundle")


def test_manifest_lists_every_file(tmp_path: Path) -> None:
    write_fixture_bundle(tmp_path / "bundle")
    manifest = json.loads((tmp_path / "bundle" / "manifest.json").read_text())
    assert {"item_vectors.npy", "rules/confidences.npy", "mappings.json"} <= set(manifest["files"])


def test_numpy_scores_match_torch_two_tower(tmp_path: Path) -> None:
    torch = pytest.importorskip("torch")
    from hybrid_recsys.models.confirmatory import (
        ConfirmatoryItemFeatures,
        ConfirmatoryTwoTowerConfig,
        build_confirmatory_two_tower,
    )

    num_items, num_users = 30, 6
    rng = np.random.default_rng(3)
    features = ConfirmatoryItemFeatures(
        text_embeddings=rng.normal(size=(num_items, 384)).astype(np.float32),
        category_ids=rng.integers(0, 4, size=num_items).astype(np.int64),
        num_categories=4,
        text_repository_revision="0" * 40,
        text_model_materialization_sha256=_sha("text"),
        category_mapping_sha256=_sha("category"),
        candidate_order_sha256=_sha("order"),
    )
    model = build_confirmatory_two_tower(
        num_users=num_users,
        features=features,
        config=ConfirmatoryTwoTowerConfig(64, 128, 1),
        seed=11,
    )
    histories = [[0, 4, 9], [], [1], [2, 3, 5, 7, 11, 29], [8], [10, 20]]
    write_rules(tmp_path / "rules", num_items, {})
    export_bundle(
        dict(model.state_dict()),
        raw_item_ids=list(range(1000, 1000 + num_items)),
        raw_user_ids=list(range(50, 50 + num_users)),
        histories=histories,
        rules_root=tmp_path / "rules",
        store_id=1,
        rule_weight_lambda=0.5,
        out=tmp_path / "bundle",
        model_version="parity",
    )
    runtime = HybridRuntime.load(tmp_path / "bundle")
    catalog = tuple(range(num_items))
    with torch.no_grad():
        for user, history in enumerate(histories):
            expected = model.score_user(user, tuple(history), catalog)
            actual = runtime._items64 @ runtime.user_vector(50 + user, history)
            assert np.max(np.abs(actual - expected)) <= 1e-5
