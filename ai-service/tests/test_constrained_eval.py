from __future__ import annotations

import builtins
import json
import sys
from pathlib import Path
from typing import Any

import numpy as np
import pytest

from hybrid_recsys.errors import IntegrityError
from hybrid_recsys.hashing import canonical_json_sha256, sha256_file
from hybrid_recsys.models.registry import default_spec, train_local_model
from hybrid_recsys.serving.bundle import export_bundle
from hybrid_recsys.serving.fixture import fixture_state, write_rules
from hybrid_recsys.serving.runtime import HybridRuntime
from hybrid_recsys.training.inputs import load_pipeline_inputs

TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import constrained_eval  # noqa: E402

FIXTURE_ROOT = Path(__file__).parent / "fixtures" / "fixture-retail-v1"


def _build_fixture_env(
    tmp_path: Path,
    *,
    name: str = "env",
    bundle_dataset_id: str = "fixture-retail-v1",
    rule_weight_lambda: float = 0.5,
    poison_val_in_bundle_history: bool = False,
) -> tuple[Path, Path, Path]:
    root = tmp_path / name
    snapshot_dir = root / "snapshot"
    feature_dir = root / "features"
    rules_dir = root / "rules"
    bundle_dir = root / "bundle"
    snapshot_dir.mkdir(parents=True)
    feature_dir.mkdir(parents=True)

    for src in FIXTURE_ROOT.iterdir():
        (snapshot_dir / src.name).write_bytes(src.read_bytes())

    # TRAIN-observed catalog of fixture-retail-v1 has items 0..3 -> raw (100, 50, 75, 25)
    raw_item_ids = np.array([100, 50, 75, 25], dtype=np.int64)
    text_emb = np.full((4, 384), 0.1, dtype=np.float32)
    category_ids = np.array([0, 0, 1, 1], dtype=np.int64)
    np.save(feature_dir / "raw_item_ids.npy", raw_item_ids)
    np.save(feature_dir / "text_embeddings.npy", text_emb)
    np.save(feature_dir / "category_ids.npy", category_ids)

    write_rules(rules_dir, 4, {0: [(2, 0.9), (3, 0.4)], 1: [(3, 0.8)]})
    # fixture-retail-v1 VAL targets: user 0 has 2 (raw 75), user 1 has 3 (raw 25).
    histories = (
        [[0, 1, 2], [1, 2, 3], [2, 3], [0]]
        if poison_val_in_bundle_history
        else [
            [0, 1],
            [1, 2],
            [2, 3],
            [],
        ]
    )
    export_bundle(
        fixture_state(4, 4, seed=11),
        raw_item_ids=raw_item_ids.tolist(),
        raw_user_ids=[0, 1, 2, 3],
        histories=histories,
        rules_root=rules_dir,
        store_id=1,
        rule_weight_lambda=rule_weight_lambda,
        out=bundle_dir,
        model_version="test-fixture-s42",
        source={
            "dataset_id": bundle_dataset_id,
            "seed": 42,
            "rules_manifest_sha256": sha256_file(rules_dir / "manifest.json"),
        },
    )

    config_path = root / "config.json"
    config_path.write_text(
        json.dumps(
            {
                "snapshot_root": str(snapshot_dir),
                "feature_root": str(feature_dir),
                "feature_identity": {
                    "text_repository_revision": "0" * 40,
                    "text_model_materialization_sha256": sha256_file(
                        feature_dir / "text_embeddings.npy"
                    ),
                    "category_mapping_sha256": canonical_json_sha256({"dummy": 1}),
                },
            }
        ),
        encoding="utf-8",
    )
    return config_path, bundle_dir, snapshot_dir


def test_explicit_train_history_ignores_bundle_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    config_path, bundle_dir, _ = _build_fixture_env(
        tmp_path, name="poison", poison_val_in_bundle_history=True
    )
    seen_calls: list[tuple[int | None, tuple[int, ...], int]] = []
    orig_score = HybridRuntime.score

    def spy_score(self: HybridRuntime, user_id: int | None, candidates: Any, **kwargs: Any) -> Any:
        res = orig_score(self, user_id, candidates, **kwargs)
        if self.rule_weight_lambda > 0:
            seen_calls.append(
                (user_id, tuple(sorted(kwargs.get("history", ()))), res.history_items_used)
            )
        return res

    monkeypatch.setattr(HybridRuntime, "score", spy_score)

    payload = constrained_eval.evaluate_constrained(
        config_path=config_path,
        bundle_path=bundle_dir,
        in_stock_rates=[1.0],
        seed=42,
        cutoff=2,
        bootstrap_samples=20,
        out_dir=tmp_path / "out",
    )
    assert payload["test_set_opened"] is False
    # User 0 TRAIN history is raw (50, 100); VAL item 75 must not appear despite poisoned bundle.
    by_user = {uid: (hist, used) for uid, hist, used in seen_calls}
    assert by_user[0] == ((50, 100), 2)
    assert by_user[1] == ((50, 75), 2)


def test_never_opens_test_split(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> None:
    config_path, bundle_dir, snapshot_dir = _build_fixture_env(tmp_path, name="no-test")
    (snapshot_dir / "test.jsonl").unlink()

    opened_paths: list[str] = []
    real_path_open = Path.open
    real_builtin_open = builtins.open

    def guarded_path_open(self: Path, *args: Any, **kwargs: Any) -> Any:
        opened_paths.append(str(self))
        if self.name == "test.jsonl":
            raise AssertionError("test.jsonl must never be opened")
        return real_path_open(self, *args, **kwargs)

    def guarded_builtin_open(file: Any, *args: Any, **kwargs: Any) -> Any:
        opened_paths.append(str(file))
        if str(file).endswith("test.jsonl"):
            raise AssertionError("test.jsonl must never be opened")
        return real_builtin_open(file, *args, **kwargs)

    monkeypatch.setattr(Path, "open", guarded_path_open)
    monkeypatch.setattr(builtins, "open", guarded_builtin_open)

    payload = constrained_eval.evaluate_constrained(
        config_path=config_path,
        bundle_path=bundle_dir,
        in_stock_rates=[1.0],
        seed=42,
        cutoff=2,
        bootstrap_samples=10,
        out_dir=tmp_path / "out",
    )
    assert payload["eval_split"] == "val"
    assert payload["test_set_opened"] is False
    assert not any(p.endswith("test.jsonl") for p in opened_paths)


def test_dataset_id_mismatch_fails(tmp_path: Path) -> None:
    config_path, bundle_dir, _ = _build_fixture_env(
        tmp_path, name="mismatch", bundle_dataset_id="different-dataset-v9"
    )
    with pytest.raises(IntegrityError, match="dataset_id"):
        constrained_eval.evaluate_constrained(
            config_path=config_path,
            bundle_path=bundle_dir,
            in_stock_rates=[1.0],
            seed=42,
            cutoff=2,
            bootstrap_samples=10,
            out_dir=tmp_path / "out",
        )


def test_reproducibility_and_seed_changes_mask(tmp_path: Path) -> None:
    config_path, bundle_dir, _ = _build_fixture_env(tmp_path, name="repro")
    out_a = tmp_path / "out_a"
    out_b = tmp_path / "out_b"

    constrained_eval.evaluate_constrained(
        config_path=config_path,
        bundle_path=bundle_dir,
        in_stock_rates=[1.0, 0.75],
        seed=42,
        cutoff=2,
        bootstrap_samples=25,
        out_dir=out_a,
    )
    constrained_eval.evaluate_constrained(
        config_path=config_path,
        bundle_path=bundle_dir,
        in_stock_rates=[1.0, 0.75],
        seed=42,
        cutoff=2,
        bootstrap_samples=25,
        out_dir=out_b,
    )

    assert (out_a / "constrained_eval.json").read_bytes() == (
        out_b / "constrained_eval.json"
    ).read_bytes()
    assert (out_a / "constrained_eval.md").read_bytes() == (
        out_b / "constrained_eval.md"
    ).read_bytes()

    mask_42 = constrained_eval.sample_in_stock_mask(40, 0.75, seed=42)
    mask_99 = constrained_eval.sample_in_stock_mask(40, 0.75, seed=99)
    assert not np.array_equal(mask_42, mask_99)


def test_lambda_zero_matches_deep_only(tmp_path: Path) -> None:
    config_path, bundle_dir, _ = _build_fixture_env(tmp_path, name="lam0", rule_weight_lambda=0.0)
    payload = constrained_eval.evaluate_constrained(
        config_path=config_path,
        bundle_path=bundle_dir,
        in_stock_rates=[1.0],
        seed=42,
        cutoff=2,
        bootstrap_samples=20,
        out_dir=tmp_path / "out",
    )
    rate_block = payload["rates"][0]
    assert rate_block["methods"]["Hybrid"] == rate_block["methods"]["Deep-only"]
    comp = rate_block["paired_comparisons"]["hybrid_minus_deep_only"]
    assert comp["HR@2"]["mean_delta"] == 0.0
    assert comp["NDCG@2"]["mean_delta"] == 0.0
    rule_comp = rate_block["paired_comparisons"]["hybrid_minus_rule_only"]
    assert set(rule_comp) == {"baseline", "HR@2", "NDCG@2"}
    md_text = (tmp_path / "out" / "constrained_eval.md").read_text(encoding="utf-8")
    assert "Hybrid - Rule-only" in md_text
    assert "Hybrid vs Rule-only (`@2`)" in md_text


def test_ab_push_builder_assigns_single_arm_and_respects_no_mostpop() -> None:
    rows, stats = constrained_eval._build_ab_push_rows(
        dataset_id="ds",
        bundle_id="b1",
        seed=42,
        rate=0.85,
        raw_items=np.array([101, 102, 103, 104], dtype=np.int64),
        raw_users=(10, 20, 30, 40),
        eval_uids=[0, 1, 2, 3],
        topk_hybrid={u: [(0, 1.5), (1, 1.0)] for u in range(4)},
        topk_rule={u: [(2, 0.9), (3, 0.4)] for u in range(4)},
        positives_by_uid={u: {0, 2} for u in range(4)},
        max_users=4,
    )
    assert stats["users_selected"] == 4
    by_user_arms: dict[int, set[str]] = {}
    for row in rows:
        assert row["source"] in {"hybrid_ai", "apriori"}
        assert row["action"] in {"recommended", "clicked"}
        assert 1 <= row["metadata"]["position"] <= 5
        by_user_arms.setdefault(row["userId"], set()).add(row["metadata"]["arm"])
    assert all(len(arms) == 1 for arms in by_user_arms.values())


def test_baseline_scorers_match_registry_on_fixture(tmp_path: Path) -> None:
    config_path, bundle_dir, _ = _build_fixture_env(tmp_path, name="baselines")
    cfg = constrained_eval._resolve_eval_config(config_path)
    inputs = load_pipeline_inputs(
        cfg.snapshot_root,
        cfg.feature_root,
        dataset_id=cfg.dataset_id,
        identity=cfg.feature_identity,
    )
    protocol = inputs.validation_protocol
    runtime = HybridRuntime.load(bundle_dir)

    raw_to_internal = {int(rid): idx for idx, rid in enumerate(inputs.snapshot.raw_item_ids)}
    proto_to_internal = tuple(raw_to_internal[int(rid)] for rid in protocol.raw_item_ids)

    mostpop_bundle = train_local_model(inputs.snapshot, protocol, default_spec("mostpop"), seed=42)
    rule_bundle = train_local_model(inputs.snapshot, protocol, default_spec("rule_only"), seed=42)

    got_pop = constrained_eval._build_mostpop_scores(inputs)
    expected_pop = np.asarray(mostpop_bundle.scorer(0, proto_to_internal), dtype=np.float64)
    np.testing.assert_allclose(got_pop, expected_pop, atol=0.0, rtol=0.0)

    got_rules = constrained_eval._build_rule_only_scores(inputs, runtime, rules_root=None)
    for uid in protocol.eligible_user_ids:
        expected_rule = np.asarray(rule_bundle.scorer(uid, proto_to_internal), dtype=np.float64)
        np.testing.assert_allclose(got_rules[uid], expected_rule, atol=0.0, rtol=0.0)


def test_verify_s4_parity_enforces_strict_topk_and_gauc_tolerances(tmp_path: Path) -> None:
    val_dir = tmp_path / "work" / "validation"
    hybrid_ref = val_dir / "hybrid-l0.5-s42" / "result.json"
    deep_ref = val_dir / "deep-s42" / "result.json"
    rule_ref = val_dir / "rule" / "result.json"
    mostpop_ref = val_dir / "mostpop" / "result.json"
    base_metrics = {
        "Hybrid": {"HR@10": 0.20, "NDCG@10": 0.065, "GAUC": 0.8384665672697466},
        "Deep-only": {"HR@10": 0.09, "NDCG@10": 0.020, "GAUC": 0.8301560578140014},
        "Rule-only": {"HR@10": 0.195, "NDCG@10": 0.062, "GAUC": 0.577},
        "MostPop": {"HR@10": 0.012, "NDCG@10": 0.0018, "GAUC": 0.683},
    }
    refs = {
        "Hybrid": (hybrid_ref, base_metrics["Hybrid"]),
        "Deep-only": (deep_ref, base_metrics["Deep-only"]),
        "Rule-only": (rule_ref, base_metrics["Rule-only"]),
        "MostPop": (mostpop_ref, base_metrics["MostPop"]),
    }

    report = constrained_eval._verify_s4_parity(
        refs,
        {
            "Hybrid": {
                "HR@10": 0.20,
                "NDCG@10": 0.065,
                "GAUC": base_metrics["Hybrid"]["GAUC"] + 3e-8,
            },
            "Deep-only": {
                "HR@10": 0.09,
                "NDCG@10": 0.020,
                "GAUC": base_metrics["Deep-only"]["GAUC"] + 3e-8,
            },
            "Rule-only": dict(base_metrics["Rule-only"]),
            "MostPop": dict(base_metrics["MostPop"]),
        },
        val_cutoff=10,
    )
    assert report["verified"] is True
    assert report["tolerance"] == 1e-9
    assert report["gauc_tolerance"] == 1e-6

    with pytest.raises(IntegrityError, match=r"Hybrid HR@10"):
        constrained_eval._verify_s4_parity(
            refs,
            {
                **{k: dict(v) for k, v in base_metrics.items()},
                "Hybrid": {**base_metrics["Hybrid"], "HR@10": 0.20 + 2e-9},
            },
            val_cutoff=10,
        )

    with pytest.raises(IntegrityError, match=r"Hybrid NDCG@10"):
        constrained_eval._verify_s4_parity(
            refs,
            {
                **{k: dict(v) for k, v in base_metrics.items()},
                "Hybrid": {**base_metrics["Hybrid"], "NDCG@10": 0.065 + 2e-9},
            },
            val_cutoff=10,
        )

    with pytest.raises(IntegrityError, match=r"Deep-only GAUC"):
        constrained_eval._verify_s4_parity(
            refs,
            {
                **{k: dict(v) for k, v in base_metrics.items()},
                "Deep-only": {
                    **base_metrics["Deep-only"],
                    "GAUC": base_metrics["Deep-only"]["GAUC"] + 2e-6,
                },
            },
            val_cutoff=10,
        )

    with pytest.raises(IntegrityError, match=r"MostPop HR@10"):
        constrained_eval._verify_s4_parity(
            refs,
            {
                **{k: dict(v) for k, v in base_metrics.items()},
                "MostPop": {**base_metrics["MostPop"], "HR@10": 0.012 + 2e-9},
            },
            val_cutoff=10,
        )

    with pytest.raises(IntegrityError, match=r"Rule-only NDCG@10"):
        constrained_eval._verify_s4_parity(
            refs,
            {
                **{k: dict(v) for k, v in base_metrics.items()},
                "Rule-only": {**base_metrics["Rule-only"], "NDCG@10": 0.062 + 2e-9},
            },
            val_cutoff=10,
        )
