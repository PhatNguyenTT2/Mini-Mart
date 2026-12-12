"""Stock-constrained offline evaluator on frozen VAL protocol + A/B feedback simulator.

Evaluates Hybrid, Deep-only, Rule-only, and MostPop on the frozen validation protocol
under deterministic catalog in-stock sampling, with paired and shared-resample bootstrap
confidence intervals. Never opens or touches TEST data.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import sys
import urllib.error
import urllib.request
import uuid
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray

from hybrid_recsys.data.pair_rules import load_pair_rule_table
from hybrid_recsys.data.rules import AprioriRuleTable
from hybrid_recsys.errors import IntegrityError
from hybrid_recsys.evaluation.metrics import ranking_metrics
from hybrid_recsys.hashing import sha256_file
from hybrid_recsys.models.baselines import MostPopScorer
from hybrid_recsys.models.confirmatory import ConfirmatoryRuleScorer
from hybrid_recsys.models.proposed import RuleOnlyScorer
from hybrid_recsys.protocol import PreparedProtocol
from hybrid_recsys.serving.runtime import HybridRuntime
from hybrid_recsys.statistics.bootstrap import paired_bootstrap_delta
from hybrid_recsys.training.inputs import FeatureIdentity, PipelineInputs, load_pipeline_inputs

PARITY_TOLERANCE = 1e-9
GAUC_PARITY_TOLERANCE = 1e-6
LOCAL_STORE_COVERAGE_NOTE = (
    "Deployment shelf coverage (local minimart_catalog vs deployed bundle "
    "`75b1bb4b492b656a`): **95.17%** of active stocked items are covered inside the "
    "bundle; the remaining ~4.83% fall back to DB co-purchase/popularity rules "
    "at serving time. By protocol design, the offline table below sets "
    "`out_of_catalog_rate = 0.00%` because candidate scoring evaluates over the "
    "frozen 4,950-item TRAIN-observed protocol catalog."
)


@dataclass(frozen=True)
class ConstrainedConfig:
    snapshot_root: Path
    feature_root: Path
    rules_root: Path | None
    work_root: Path | None
    dataset_id: str | None
    feature_identity: FeatureIdentity


def _resolve_eval_config(config_path: Path) -> ConstrainedConfig:
    resolved = config_path.resolve()
    raw = json.loads(resolved.read_text(encoding="utf-8"))

    def _resolve(value: str | None) -> Path | None:
        if not value:
            return None
        path = Path(value).expanduser()
        return path if path.is_absolute() else (resolved.parent / path).resolve()

    snapshot_root = _resolve(raw.get("snapshot_root"))
    feature_root = _resolve(raw.get("feature_root"))
    if snapshot_root is None or feature_root is None:
        raise IntegrityError("config must specify snapshot_root and feature_root")
    return ConstrainedConfig(
        snapshot_root=snapshot_root,
        feature_root=feature_root,
        rules_root=_resolve(raw.get("rules_root")),
        work_root=_resolve(raw.get("work_root")),
        dataset_id=raw.get("dataset_id"),
        feature_identity=FeatureIdentity(**raw.get("feature_identity", {})),
    )


def sample_in_stock_mask(num_items: int, in_stock_rate: float, seed: int) -> NDArray[np.bool_]:
    """Deterministically sample the in-stock catalog subset over protocol items."""
    if num_items < 1:
        raise IntegrityError("catalog must contain at least one item")
    if not np.isfinite(in_stock_rate) or in_stock_rate <= 0.0 or in_stock_rate > 1.0:
        raise ValueError("in_stock_rate must be in (0.0, 1.0]")
    if seed < 0:
        raise ValueError("seed must be non-negative")
    if abs(in_stock_rate - 1.0) <= 1e-12:
        return np.ones(num_items, dtype=bool)
    rng = np.random.Generator(np.random.PCG64(seed))
    keep_count = max(1, min(num_items, round(float(in_stock_rate) * num_items)))
    chosen = rng.choice(num_items, size=keep_count, replace=False)
    mask = np.zeros(num_items, dtype=bool)
    mask[chosen] = True
    return mask


def _build_mostpop_scores(inputs: PipelineInputs) -> NDArray[np.float64]:
    """Score TRAIN organic purchase counts mapped by raw ID to protocol candidate order."""
    organic_train = tuple(
        event
        for event in inputs.snapshot.events_by_split["train"]
        if event.event_origin == "organic"
    )
    raw_to_internal = {int(raw_id): idx for idx, raw_id in enumerate(inputs.snapshot.raw_item_ids)}
    proto_to_internal = tuple(
        raw_to_internal[int(raw_id)] for raw_id in inputs.validation_protocol.raw_item_ids
    )
    scorer = MostPopScorer(organic_train)
    return np.asarray(scorer(0, proto_to_internal), dtype=np.float64)


def _build_rule_only_scores(
    inputs: PipelineInputs,
    runtime: HybridRuntime,
    rules_root: Path | None,
) -> dict[int, NDArray[np.float64]]:
    """Score Rule-only baseline using package scorer without custom tie-breaking."""
    protocol = inputs.validation_protocol
    if rules_root is not None:
        source_meta = runtime.manifest.get("source", {})
        expected_sha = str(
            source_meta.get("rules_manifest_sha256") or sha256_file(rules_root / "manifest.json")
        )
        pair_rules = load_pair_rule_table(rules_root, expected_manifest_sha256=expected_sha)
        try:
            scorer = ConfirmatoryRuleScorer(protocol, pair_rules)
            return {
                uid: np.asarray(scorer(uid, protocol.candidate_item_ids), dtype=np.float64)
                for uid in protocol.eligible_user_ids
            }
        finally:
            pair_rules.close()

    raw_rules = AprioriRuleTable.fit(inputs.snapshot, min_support=1)
    item_map = inputs.item_id_map
    proto_rules = AprioriRuleTable(
        pair_confidence={
            (item_map[left], item_map[right]): conf
            for (left, right), conf in raw_rules.pair_confidence.items()
            if left in item_map and right in item_map
        },
        context_counts={
            item_map[item_id]: count
            for item_id, count in raw_rules.context_counts.items()
            if item_id in item_map
        },
        basket_count=raw_rules.basket_count,
        min_support=raw_rules.min_support,
    )
    rule_scorer = RuleOnlyScorer(protocol, proto_rules)
    return {
        uid: np.asarray(rule_scorer(uid, protocol.candidate_item_ids), dtype=np.float64)
        for uid in protocol.eligible_user_ids
    }


def _validate_bundle_against_inputs(
    inputs: PipelineInputs,
    runtime: HybridRuntime,
    work_root: Path | None,
) -> int | None:
    protocol = inputs.validation_protocol
    if protocol.manifest.test_set_opened:
        raise IntegrityError("validation protocol unexpectedly opened TEST")
    if set(inputs.snapshot.events_by_split) != {"train", "val"}:
        raise IntegrityError("constrained evaluation permits TRAIN and VAL splits only")

    source = runtime.manifest.get("source", {})
    bundle_dataset_id = source.get("dataset_id")
    if bundle_dataset_id != inputs.snapshot.manifest.dataset_id:
        raise IntegrityError(
            f"bundle dataset_id {bundle_dataset_id!r} != snapshot "
            f"{inputs.snapshot.manifest.dataset_id!r}"
        )
    if tuple(runtime.arrays.raw_item_ids) != tuple(protocol.raw_item_ids):
        raise IntegrityError("bundle raw_item_ids differ from protocol TRAIN catalog")

    bundle_seed = source.get("seed")
    if bundle_seed is not None and (
        isinstance(bundle_seed, bool) or not isinstance(bundle_seed, int)
    ):
        raise IntegrityError("bundle manifest.source.seed must be an integer when present")

    if work_root is not None and (work_root / "freeze.json").is_file():
        freeze = json.loads((work_root / "freeze.json").read_text(encoding="utf-8"))
        # Thesis paper-rerun bundle corresponds to seed 42; fail if bundle seed disagrees.
        if bundle_seed != 42:
            raise IntegrityError(f"expected bundle source.seed == 42, found {bundle_seed!r}")
        frozen_lambda = float(freeze["selected"]["lambda"])
        if abs(float(runtime.rule_weight_lambda) - frozen_lambda) > 1e-12:
            raise IntegrityError(
                f"bundle lambda {runtime.rule_weight_lambda} != freeze.json {frozen_lambda}"
            )
    return int(bundle_seed) if bundle_seed is not None else None


def _score_unmasked_with_runtime(
    runtime: HybridRuntime,
    raw_user_id: int,
    unmasked_raw_items: Sequence[int],
    train_history_raw: Sequence[int],
    raw_to_pos: dict[int, int],
    num_items: int,
) -> NDArray[np.float64]:
    result = runtime.score(
        raw_user_id,
        unmasked_raw_items,
        history=train_history_raw,
        explain=False,
    )
    scores = np.zeros(num_items, dtype=np.float64)
    for row in result.rankings:
        scores[raw_to_pos[row.product_id]] = float(row.score)
    return scores


def _metrics_at_cutoff_from_top(
    top_indices: Sequence[int],
    positive_indices: set[int],
    cutoff: int,
) -> tuple[float, float]:
    top = top_indices[:cutoff]
    relevant_ranks = [rank + 1 for rank, idx in enumerate(top) if int(idx) in positive_indices]
    hit = 1.0 if relevant_ranks else 0.0
    dcg = sum(1.0 / np.log2(rank + 1) for rank in relevant_ranks)
    ideal_count = min(len(positive_indices), cutoff)
    idcg = sum(1.0 / np.log2(rank + 1) for rank in range(1, ideal_count + 1))
    ndcg = float(dcg / idcg) if idcg else 0.0
    return hit, ndcg


def _shared_bootstrap_ci(
    values: NDArray[np.float64],
    resample_indices: NDArray[np.intp],
) -> tuple[float, float, float]:
    if values.size == 0:
        raise IntegrityError("cannot bootstrap empty metric array")
    mean_val = float(np.mean(values))
    rep_means = values[resample_indices].mean(axis=1)
    lower, upper = np.quantile(rep_means, [0.025, 0.975], method="linear")
    return mean_val, float(lower), float(upper)


def _load_val_result_json(
    work_root: Path | None,
    lam: float,
    bundle_seed: int | None,
) -> dict[str, tuple[Path, dict[str, float]]] | None:
    if work_root is None or bundle_seed is None:
        return None
    val_dir = work_root / "validation"
    if not val_dir.is_dir():
        return None
    expected_paths = {
        "Hybrid": val_dir / f"hybrid-l{lam:g}-s{bundle_seed}" / "result.json",
        "Deep-only": val_dir / f"deep-s{bundle_seed}" / "result.json",
        "Rule-only": val_dir / "rule" / "result.json",
        "MostPop": val_dir / "mostpop" / "result.json",
    }
    missing = [str(path) for path in expected_paths.values() if not path.is_file()]
    if missing:
        raise IntegrityError(f"missing S4 VAL reference artifacts: {', '.join(missing)}")
    return {
        method: (path, json.loads(path.read_text(encoding="utf-8"))["metrics"])
        for method, path in expected_paths.items()
    }


def _verify_s4_parity(
    refs: dict[str, tuple[Path, dict[str, float]]],
    actual_val_metrics: dict[str, dict[str, float]],
    val_cutoff: int,
) -> dict[str, Any]:
    report: dict[str, Any] = {
        "tolerance": PARITY_TOLERANCE,
        "gauc_tolerance": GAUC_PARITY_TOLERANCE,
        "val_cutoff": val_cutoff,
        "verified": True,
        "methods": {},
    }
    for method in ("Hybrid", "Deep-only", "Rule-only", "MostPop"):
        ref_path, ref_metrics = refs[method]
        observed = actual_val_metrics[method]
        diffs: dict[str, Any] = {}
        for metric_name in (f"HR@{val_cutoff}", f"NDCG@{val_cutoff}", "GAUC"):
            tol = (
                GAUC_PARITY_TOLERANCE
                if (metric_name == "GAUC" and method in {"Hybrid", "Deep-only"})
                else PARITY_TOLERANCE
            )
            expected_val = float(ref_metrics[metric_name])
            actual_val = float(observed[metric_name])
            diff = abs(actual_val - expected_val)
            diffs[metric_name] = {
                "expected": expected_val,
                "actual": actual_val,
                "abs_diff": diff,
                "tolerance": tol,
            }
            if diff > tol:
                raise IntegrityError(
                    f"S4 VAL parity check failed for {method} {metric_name}: "
                    f"expected={expected_val:.16f} actual={actual_val:.16f} "
                    f"diff={diff:.3e} > {tol:.1e} (ref={ref_path.name})"
                )
        report["methods"][method] = {
            "reference_file": str(ref_path.relative_to(ref_path.parents[2]).as_posix()),
            "metrics": diffs,
        }
    return report


def _build_ab_push_rows(
    *,
    dataset_id: str,
    bundle_id: str,
    seed: int,
    rate: float,
    raw_items: NDArray[np.int64],
    raw_users: tuple[int, ...],
    eval_uids: Sequence[int],
    topk_hybrid: dict[int, list[tuple[int, float]]],
    topk_rule: dict[int, list[tuple[int, float]]],
    positives_by_uid: dict[int, set[int]],
    max_users: int,
) -> tuple[list[dict[str, Any]], dict[str, int]]:
    rows: list[dict[str, Any]] = []
    stats = {
        "users_selected": 0,
        "hybrid_users": 0,
        "rule_only_users": 0,
        "hybrid_recommended": 0,
        "hybrid_clicked": 0,
        "rule_only_recommended": 0,
        "rule_only_clicked": 0,
    }
    eligible_uids = [uid for uid in eval_uids if 1 <= int(raw_users[uid]) <= 5000][
        : max(0, max_users)
    ]

    for uid in eligible_uids:
        raw_uid = int(raw_users[uid])
        bucket = hashlib.sha256(f"{seed}:{raw_uid}".encode()).digest()[0] % 2
        if bucket == 0:
            arm = "hybrid"
            source = "hybrid_ai"
            top_items = topk_hybrid[uid][:5]
        else:
            arm = "rule_only"
            source = "apriori"
            top_items = topk_rule[uid][:5]

        stats["users_selected"] += 1
        stats[f"{arm}_users"] += 1
        req_id = str(
            uuid.uuid5(
                uuid.NAMESPACE_URL,
                f"posmart-ab-v1:{dataset_id}:{bundle_id}:{seed}:{rate:.4f}:{raw_uid}:{arm}",
            )
        )
        user_pos = positives_by_uid[uid]
        for pos, (item_idx, score_val) in enumerate(top_items, start=1):
            pid = int(raw_items[item_idx])
            base_row = {
                "userId": raw_uid,
                "productId": pid,
                "source": source,
                "score": round(float(score_val), 6),
                "metadata": {
                    "arm": arm,
                    "requestId": req_id,
                    "position": pos,
                },
            }
            rows.append({**base_row, "action": "recommended"})
            stats[f"{arm}_recommended"] += 1
            if item_idx in user_pos:
                rows.append({**base_row, "action": "clicked"})
                stats[f"{arm}_clicked"] += 1
    return rows, stats


def _post_simulated_batches(
    *,
    base_url: str,
    admin_token: str,
    store_id: int,
    items: Sequence[dict[str, Any]],
    chunk_size: int = 1000,
) -> int:
    endpoint = f"{base_url.rstrip('/')}/api/chatbot/admin/simulated-feedback"
    inserted_total = 0
    for start in range(0, len(items), chunk_size):
        chunk = list(items[start : start + chunk_size])
        body = json.dumps({"storeId": store_id, "items": chunk}).encode("utf-8")
        req = urllib.request.Request(
            endpoint,
            data=body,
            headers={
                "Content-Type": "application/json",
                "Authorization": f"Bearer {admin_token}",
            },
            method="POST",
        )
        try:
            with urllib.request.urlopen(req, timeout=30) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
                inserted_total += int(payload.get("data", {}).get("insertedCount", len(chunk)))
        except urllib.error.HTTPError as err:
            detail = err.read().decode("utf-8", errors="replace")
            raise RuntimeError(f"POST {endpoint} failed with HTTP {err.code}: {detail}") from err
    return inserted_total


def _evaluate_single_rate(
    *,
    rate: float,
    seed: int,
    cutoff: int,
    bootstrap_samples: int,
    protocol: PreparedProtocol,
    raw_items: NDArray[np.int64],
    hybrid_scores: dict[int, NDArray[np.float64]],
    deep_scores: dict[int, NDArray[np.float64]],
    rule_scores: dict[int, NDArray[np.float64]],
    pop_scores: NDArray[np.float64],
    val_refs: dict[str, tuple[Path, dict[str, float]]] | None,
) -> tuple[
    dict[str, Any],
    dict[str, dict[int, list[tuple[int, float]]]],
    dict[int, set[int]],
    list[int],
]:
    num_items = len(raw_items)
    all_item_set = frozenset(range(num_items))
    in_stock_mask = sample_in_stock_mask(num_items, rate, seed)
    in_stock_count = int(np.count_nonzero(in_stock_mask))
    oos_set = {idx for idx in range(num_items) if not in_stock_mask[idx]}

    total_targets = 0
    dropped_targets = 0
    dropped_users = 0
    eval_uids: list[int] = []
    positives_by_uid: dict[int, set[int]] = {}

    method_names = ("Hybrid", "Deep-only", "Rule-only", "MostPop")
    hr_by_method: dict[str, list[float]] = {m: [] for m in method_names}
    ndcg_by_method: dict[str, list[float]] = {m: [] for m in method_names}
    unique_top_k: dict[str, set[int]] = {m: set() for m in method_names}
    topk_hybrid: dict[int, list[tuple[int, float]]] = {}
    topk_rule: dict[int, list[tuple[int, float]]] = {}

    is_unconstrained = abs(rate - 1.0) <= 1e-12
    val_cutoff = protocol.manifest.cutoff
    verify_val = is_unconstrained and val_refs is not None
    hr_val_by_method: dict[str, list[float]] = {m: [] for m in method_names}
    ndcg_val_by_method: dict[str, list[float]] = {m: [] for m in method_names}
    gauc_val_by_method: dict[str, list[float]] = {m: [] for m in method_names}

    for uid in protocol.eligible_user_ids:
        case = protocol.case_for(uid)
        raw_pos = set(case.positive_item_ids)
        pos = raw_pos - oos_set
        total_targets += len(raw_pos)
        dropped_targets += len(raw_pos) - len(pos)
        if not pos:
            dropped_users += 1
            continue

        eval_uids.append(uid)
        positives_by_uid[uid] = pos
        excluded = set(case.history_item_ids) | oos_set
        neg = all_item_set - pos - excluded

        vectors = {
            "Hybrid": hybrid_scores[uid],
            "Deep-only": deep_scores[uid],
            "Rule-only": rule_scores[uid],
            "MostPop": pop_scores,
        }

        for method in method_names:
            masked = protocol.mask_scores(uid, vectors[method])
            masked[~in_stock_mask] = -np.inf
            eval_k = val_cutoff if verify_val else cutoff
            user_row = ranking_metrics(
                scores=masked,
                positive_indices=pos,
                negative_indices=neg,
                excluded_indices=excluded,
                raw_item_ids=raw_items,
                k=eval_k,
            )
            if verify_val:
                hr_val_by_method[method].append(user_row.hit_rate)
                ndcg_val_by_method[method].append(user_row.ndcg)
                if user_row.gauc is not None:
                    gauc_val_by_method[method].append(user_row.gauc)
                hr_k, ndcg_k = _metrics_at_cutoff_from_top(user_row.ranked_indices, pos, cutoff)
                top_indices = user_row.ranked_indices[:cutoff]
            else:
                hr_k = user_row.hit_rate
                ndcg_k = user_row.ndcg
                top_indices = user_row.ranked_indices

            hr_by_method[method].append(hr_k)
            ndcg_by_method[method].append(ndcg_k)
            unique_top_k[method].update(int(i) for i in top_indices)
            if method == "Hybrid":
                topk_hybrid[uid] = [(int(i), float(masked[i])) for i in top_indices]
            elif method == "Rule-only":
                topk_rule[uid] = [(int(i), float(masked[i])) for i in top_indices]

    n_eval = len(eval_uids)
    if n_eval == 0:
        raise IntegrityError(f"no evaluable users remain at in_stock_rate={rate}")

    s4_verification: dict[str, Any] | None = None
    if verify_val and val_refs is not None:
        actual_val = {
            method: {
                f"HR@{val_cutoff}": float(np.mean(hr_val_by_method[method])),
                f"NDCG@{val_cutoff}": float(np.mean(ndcg_val_by_method[method])),
                "GAUC": float(np.mean(gauc_val_by_method[method])),
            }
            for method in method_names
        }
        s4_verification = _verify_s4_parity(val_refs, actual_val, val_cutoff)

    boot_rng = np.random.Generator(np.random.PCG64(seed))
    resample_indices = boot_rng.integers(0, n_eval, size=(bootstrap_samples, n_eval))

    hr_arrays = {m: np.asarray(hr_by_method[m], dtype=np.float64) for m in method_names}
    ndcg_arrays = {m: np.asarray(ndcg_by_method[m], dtype=np.float64) for m in method_names}

    methods_payload: dict[str, Any] = {}
    for method in method_names:
        hr_mean, hr_lo, hr_hi = _shared_bootstrap_ci(hr_arrays[method], resample_indices)
        nd_mean, nd_lo, nd_hi = _shared_bootstrap_ci(ndcg_arrays[method], resample_indices)
        methods_payload[method] = {
            f"HR@{cutoff}": {
                "mean": hr_mean,
                "ci_95_low": hr_lo,
                "ci_95_high": hr_hi,
                "n_users": n_eval,
                "samples": bootstrap_samples,
                "seed": seed,
            },
            f"NDCG@{cutoff}": {
                "mean": nd_mean,
                "ci_95_low": nd_lo,
                "ci_95_high": nd_hi,
                "n_users": n_eval,
                "samples": bootstrap_samples,
                "seed": seed,
            },
            f"coverage@{cutoff}": len(unique_top_k[method]) / in_stock_count,
            "unique_recommended_items": len(unique_top_k[method]),
        }

    comparisons: dict[str, Any] = {}
    pairs = (
        ("hybrid_minus_deep_only", "Deep-only"),
        ("hybrid_minus_rule_only", "Rule-only"),
        ("hybrid_minus_mostpop", "MostPop"),
    )
    for pair_key, baseline in pairs:
        hr_delta = paired_bootstrap_delta(
            hr_arrays["Hybrid"],
            hr_arrays[baseline],
            samples=bootstrap_samples,
            seed=seed,
        )
        nd_delta = paired_bootstrap_delta(
            ndcg_arrays["Hybrid"],
            ndcg_arrays[baseline],
            samples=bootstrap_samples,
            seed=seed,
        )
        comparisons[pair_key] = {
            "baseline": baseline,
            f"HR@{cutoff}": {
                "mean_delta": hr_delta.mean_delta,
                "ci_95_low": hr_delta.lower,
                "ci_95_high": hr_delta.upper,
                "n_users": n_eval,
                "samples": hr_delta.samples,
                "seed": hr_delta.seed,
            },
            f"NDCG@{cutoff}": {
                "mean_delta": nd_delta.mean_delta,
                "ci_95_low": nd_delta.lower,
                "ci_95_high": nd_delta.upper,
                "n_users": n_eval,
                "samples": nd_delta.samples,
                "seed": nd_delta.seed,
            },
        }

    rate_result: dict[str, Any] = {
        "in_stock_rate": float(rate),
        "in_stock_items": in_stock_count,
        "catalog_items": num_items,
        "num_users_eligible": len(protocol.eligible_user_ids),
        "evaluable_users": n_eval,
        "dropped_users": dropped_users,
        "dropped_user_rate": dropped_users / len(protocol.eligible_user_ids),
        "total_val_targets": total_targets,
        "dropped_targets": dropped_targets,
        "dropped_target_rate": dropped_targets / total_targets if total_targets else 0.0,
        "out_of_catalog_rate": 0.0,
        "methods": methods_payload,
        "paired_comparisons": comparisons,
    }
    if s4_verification is not None:
        rate_result["s4_val_verification"] = s4_verification

    return rate_result, {"Hybrid": topk_hybrid, "Rule-only": topk_rule}, positives_by_uid, eval_uids


def render_markdown(payload: dict[str, Any]) -> str:
    """Render deterministic Markdown report covering all evaluated in-stock rates."""
    cutoff = int(payload["cutoff"])
    lines: list[str] = [
        "# Stock-Constrained Offline Evaluation (VAL Protocol)",
        "",
        f"- **Dataset ID:** `{payload['dataset_id']}`",
        f"- **Bundle ID:** `{payload['bundle_id']}` (`{payload['model_version']}`)",
        (
            f"- **Bundle Seed:** `{payload['bundle_seed']}` | "
            f"**Rule Weight λ:** `{payload['rule_weight_lambda']}`"
        ),
        (
            f"- **Evaluation Split:** `{payload['eval_split']}` "
            f"(`test_set_opened={payload['test_set_opened']}`)"
        ),
        (
            f"- **Stock/Bootstrap Seed:** `{payload['seed']}` | "
            f"**Bootstrap Samples:** `{payload['bootstrap_samples']}` | "
            f"**Cutoff:** `@{cutoff}`"
        ),
        (
            f"- **Catalog (Protocol = Bundle):** `{payload['catalog_items']}` TRAIN-observed items "
            "(`out_of_catalog_rate = 0.00%` by protocol design)"
        ),
        "",
        f"> **Deployment Coverage Note:** {payload['deployment_coverage_note']}",
        "",
    ]

    for rate_block in payload["rates"]:
        rate = rate_block["in_stock_rate"]
        lines.extend(
            [
                (
                    f"## In-Stock Rate = `{rate:.2f}` "
                    f"({rate_block['in_stock_items']}/{rate_block['catalog_items']} available)"
                ),
                "",
                (
                    f"- Eligible VAL users: `{rate_block['num_users_eligible']}` | "
                    f"Evaluable users: `{rate_block['evaluable_users']}` "
                    f"(dropped: `{rate_block['dropped_user_rate']:.2%}`) | "
                    f"VAL targets dropped (OOS): "
                    f"`{rate_block['dropped_targets']}/{rate_block['total_val_targets']}` "
                    f"(`{rate_block['dropped_target_rate']:.2%}`) | "
                    f"`out_of_catalog_rate`: `{rate_block['out_of_catalog_rate']:.2%}`"
                ),
                "",
                (
                    f"| Method | HR@{cutoff} (95% CI) | NDCG@{cutoff} (95% CI) | "
                    f"Coverage@{cutoff} | n_users |"
                ),
                "|---|---|---|---:|---:|",
            ]
        )
        for method in ("Hybrid", "Deep-only", "Rule-only", "MostPop"):
            m = rate_block["methods"][method]
            hr = m[f"HR@{cutoff}"]
            nd = m[f"NDCG@{cutoff}"]
            cov = m[f"coverage@{cutoff}"]
            lines.append(
                f"| {method} | "
                f"{hr['mean']:.4f} [{hr['ci_95_low']:.4f}, {hr['ci_95_high']:.4f}] | "
                f"{nd['mean']:.4f} [{nd['ci_95_low']:.4f}, {nd['ci_95_high']:.4f}] | "
                f"{cov:.2%} | {hr['n_users']} |"
            )

        lines.extend(
            [
                "",
                (
                    f"### Paired Bootstrap Comparisons "
                    f"(seed={payload['seed']}, samples={payload['bootstrap_samples']})"
                ),
                "",
                "| Comparison | Metric | Mean Delta | 95% CI | n_users |",
                "|---|---|---:|---|---:|",
            ]
        )
        for pair_key, label in (
            ("hybrid_minus_deep_only", "Hybrid - Deep-only"),
            ("hybrid_minus_rule_only", "Hybrid - Rule-only"),
            ("hybrid_minus_mostpop", "Hybrid - MostPop"),
        ):
            comp = rate_block["paired_comparisons"][pair_key]
            for metric_name in (f"HR@{cutoff}", f"NDCG@{cutoff}"):
                d = comp[metric_name]
                lines.append(
                    f"| {label} | {metric_name} | {d['mean_delta']:+.4f} | "
                    f"[{d['ci_95_low']:+.4f}, {d['ci_95_high']:+.4f}] | {d['n_users']} |"
                )

        rule_comp = rate_block["paired_comparisons"]["hybrid_minus_rule_only"]
        rule_notes: list[str] = []
        for metric_name in (f"HR@{cutoff}", f"NDCG@{cutoff}"):
            d = rule_comp[metric_name]
            lo, hi = d["ci_95_low"], d["ci_95_high"]
            if lo > 0.0:
                rule_notes.append(
                    f"{metric_name} 95% CI [{lo:+.4f}, {hi:+.4f}] is strictly above 0"
                )
            elif hi < 0.0:
                rule_notes.append(
                    f"{metric_name} 95% CI [{lo:+.4f}, {hi:+.4f}] is strictly below 0"
                )
            else:
                rule_notes.append(
                    f"{metric_name} 95% CI [{lo:+.4f}, {hi:+.4f}] includes 0 "
                    f"(insufficient evidence that Hybrid exceeds Rule-only at @{cutoff})"
                )
        lines.extend(["", f"> **Hybrid vs Rule-only (`@{cutoff}`):** {'; '.join(rule_notes)}."])

        if "s4_val_verification" in rate_block:
            ver = rate_block["s4_val_verification"]
            topk_tol = ver["tolerance"]
            gauc_tol = ver.get("gauc_tolerance", GAUC_PARITY_TOLERANCE)
            lines.extend(
                [
                    "",
                    (
                        "### S4 Baseline Parity Check against Pipeline VAL Artifacts "
                        f"(HR/NDCG tol <= {topk_tol:.0e}, GAUC tol <= {gauc_tol:.0e})"
                    ),
                    "",
                    (
                        "| Method | Reference File | Metric | "
                        "Expected (VAL) | Actual | Abs Diff | Tolerance |"
                    ),
                    "|---|---|---|---:|---:|---:|---:|",
                ]
            )
            for method in ("Hybrid", "Deep-only", "Rule-only", "MostPop"):
                m_ver = ver["methods"][method]
                ref_file = m_ver["reference_file"]
                for metric_name in (f"HR@{ver['val_cutoff']}", f"NDCG@{ver['val_cutoff']}", "GAUC"):
                    dm = m_ver["metrics"][metric_name]
                    tol = dm.get(
                        "tolerance",
                        gauc_tol
                        if (metric_name == "GAUC" and method in {"Hybrid", "Deep-only"})
                        else topk_tol,
                    )
                    lines.append(
                        f"| {method} | `{ref_file}` | {metric_name} | "
                        f"{dm['expected']:.6f} | {dm['actual']:.6f} | "
                        f"{dm['abs_diff']:.2e} | `<= {tol:.0e}` |"
                    )
            lines.extend(
                [
                    "",
                    (
                        f"> Note: `HR@{ver['val_cutoff']}` and `NDCG@{ver['val_cutoff']}` "
                        f"match pipeline VAL `result.json` within `<= {topk_tol:.0e}`; "
                        f"full-catalog `GAUC` (~24.5M pos-neg pairs) uses `<= {gauc_tol:.0e}` "
                        "due to PyTorch `float32` training vs NumPy `float64` serving rounding."
                    ),
                ]
            )
        lines.append("")

    return "\n".join(lines).rstrip() + "\n"


def evaluate_constrained(
    *,
    config_path: Path,
    bundle_path: Path,
    in_stock_rates: Sequence[float],
    seed: int = 42,
    cutoff: int = 5,
    bootstrap_samples: int = 1000,
    out_dir: Path,
    push_url: str | None = None,
    admin_token: str | None = None,
    store_id: int = 1,
    push_max_users: int = 400,
    push_rate: float = 0.85,
) -> dict[str, Any]:
    """Run constrained offline evaluation on TRAIN+VAL without accessing TEST."""
    if not in_stock_rates:
        raise ValueError("at least one in_stock_rate is required")
    if cutoff < 1:
        raise ValueError("cutoff must be positive")
    if bootstrap_samples < 1:
        raise ValueError("bootstrap_samples must be positive")

    cfg = _resolve_eval_config(config_path)
    inputs = load_pipeline_inputs(
        cfg.snapshot_root,
        cfg.feature_root,
        dataset_id=cfg.dataset_id,
        identity=cfg.feature_identity,
    )
    runtime = HybridRuntime.load(bundle_path.resolve())
    bundle_seed = _validate_bundle_against_inputs(inputs, runtime, cfg.work_root)

    protocol = inputs.validation_protocol
    raw_items = np.asarray(protocol.raw_item_ids, dtype=np.int64)
    num_items = len(raw_items)
    if cutoff > num_items:
        raise ValueError(f"cutoff {cutoff} exceeds catalog size {num_items}")

    runtime_deep = HybridRuntime(replace(runtime.arrays, rule_weight_lambda=0.0))
    pop_scores = _build_mostpop_scores(inputs)
    rule_scores = _build_rule_only_scores(inputs, runtime, cfg.rules_root)

    raw_users = inputs.snapshot.raw_user_ids
    raw_to_pos = {int(rid): idx for idx, rid in enumerate(protocol.raw_item_ids)}

    hybrid_scores: dict[int, NDArray[np.float64]] = {}
    deep_scores: dict[int, NDArray[np.float64]] = {}

    for uid in protocol.eligible_user_ids:
        case = protocol.case_for(uid)
        raw_uid = int(raw_users[uid])
        hist_dense = sorted(case.history_item_ids)
        train_hist_raw = tuple(int(protocol.raw_item_ids[i]) for i in hist_dense)
        unmasked_raw = tuple(
            int(protocol.raw_item_ids[i])
            for i in range(num_items)
            if i not in case.history_item_ids
        )
        hybrid_scores[uid] = _score_unmasked_with_runtime(
            runtime, raw_uid, unmasked_raw, train_hist_raw, raw_to_pos, num_items
        )
        deep_scores[uid] = _score_unmasked_with_runtime(
            runtime_deep, raw_uid, unmasked_raw, train_hist_raw, raw_to_pos, num_items
        )

    val_refs = _load_val_result_json(cfg.work_root, runtime.rule_weight_lambda, bundle_seed)

    rate_blocks: list[dict[str, Any]] = []
    push_context: dict[str, Any] | None = None

    for rate in in_stock_rates:
        rate_block, topk_maps, positives_by_uid, eval_uids = _evaluate_single_rate(
            rate=float(rate),
            seed=seed,
            cutoff=cutoff,
            bootstrap_samples=bootstrap_samples,
            protocol=protocol,
            raw_items=raw_items,
            hybrid_scores=hybrid_scores,
            deep_scores=deep_scores,
            rule_scores=rule_scores,
            pop_scores=pop_scores,
            val_refs=val_refs,
        )
        rate_blocks.append(rate_block)
        if abs(float(rate) - float(push_rate)) <= 1e-6 or push_context is None:
            push_context = {
                "rate": float(rate),
                "eval_uids": eval_uids,
                "topk_hybrid": topk_maps["Hybrid"],
                "topk_rule": topk_maps["Rule-only"],
                "positives_by_uid": positives_by_uid,
            }

    payload: dict[str, Any] = {
        "schema_version": "constrained-eval/1.0",
        "dataset_id": inputs.snapshot.manifest.dataset_id,
        "bundle_id": runtime.bundle_id,
        "model_version": runtime.model_version,
        "bundle_seed": bundle_seed,
        "rule_weight_lambda": float(runtime.rule_weight_lambda),
        "eval_split": protocol.manifest.split,
        "test_set_opened": bool(protocol.manifest.test_set_opened),
        "seed": seed,
        "cutoff": cutoff,
        "bootstrap_samples": bootstrap_samples,
        "catalog_items": num_items,
        "out_of_catalog_rate": 0.0,
        "deployment_coverage_note": LOCAL_STORE_COVERAGE_NOTE,
        "rates": rate_blocks,
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    json_text = json.dumps(payload, indent=2, sort_keys=True) + "\n"
    md_text = render_markdown(payload)
    (out_dir / "constrained_eval.json").write_text(json_text, encoding="utf-8")
    (out_dir / "constrained_eval.md").write_text(md_text, encoding="utf-8")

    if push_url:
        if not admin_token:
            raise ValueError("--admin-token is required when using --push-feedback")
        if push_context is None:
            raise IntegrityError("missing evaluation context for --push-feedback")
        rows, push_stats = _build_ab_push_rows(
            dataset_id=inputs.snapshot.manifest.dataset_id,
            bundle_id=runtime.bundle_id,
            seed=seed,
            rate=push_context["rate"],
            raw_items=raw_items,
            raw_users=raw_users,
            eval_uids=push_context["eval_uids"],
            topk_hybrid=push_context["topk_hybrid"],
            topk_rule=push_context["topk_rule"],
            positives_by_uid=push_context["positives_by_uid"],
            max_users=push_max_users,
        )
        inserted = _post_simulated_batches(
            base_url=push_url,
            admin_token=admin_token,
            store_id=store_id,
            items=rows,
        )
        payload["push_summary"] = {**push_stats, "inserted_count": inserted}

    return payload


def _parse_rates(single_rate: float, csv_rates: str | None) -> list[float]:
    if not csv_rates:
        return [float(single_rate)]
    return [float(part.strip()) for part in csv_rates.split(",") if part.strip()]


def main(argv: Sequence[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--bundle", required=True, type=Path)
    parser.add_argument("--in-stock-rate", type=float, default=0.85)
    parser.add_argument(
        "--in-stock-rates",
        type=str,
        default=None,
        help="Optional comma-separated rates (e.g. 1.0,0.92,0.85) evaluated in one snapshot load",
    )
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--cutoff", type=int, default=5)
    parser.add_argument("--bootstrap-samples", type=int, default=1000)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--push-feedback", dest="push_url", type=str, default=None)
    parser.add_argument("--admin-token", type=str, default=None)
    parser.add_argument("--store-id", type=int, default=1)
    parser.add_argument("--push-max-users", type=int, default=400)
    parser.add_argument("--push-rate", type=float, default=0.85)
    args = parser.parse_args(argv)

    rates = _parse_rates(args.in_stock_rate, args.in_stock_rates)
    payload = evaluate_constrained(
        config_path=args.config,
        bundle_path=args.bundle,
        in_stock_rates=rates,
        seed=args.seed,
        cutoff=args.cutoff,
        bootstrap_samples=args.bootstrap_samples,
        out_dir=args.out,
        push_url=args.push_url,
        admin_token=args.admin_token,
        store_id=args.store_id,
        push_max_users=args.push_max_users,
        push_rate=args.push_rate,
    )
    summary = {
        "dataset_id": payload["dataset_id"],
        "bundle_id": payload["bundle_id"],
        "seed": payload["seed"],
        "rates": [r["in_stock_rate"] for r in payload["rates"]],
        "out": str(args.out),
    }
    if "push_summary" in payload:
        summary["push_summary"] = payload["push_summary"]
    print(json.dumps(summary, sort_keys=True))
    return 0


if __name__ == "__main__":
    sys.exit(main())
