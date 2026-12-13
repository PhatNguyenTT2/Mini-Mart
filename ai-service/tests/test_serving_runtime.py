from __future__ import annotations

from pathlib import Path

import numpy as np
import pytest

from hybrid_recsys.serving.fixture import FIXTURE_ITEM_IDS, write_fixture_bundle
from hybrid_recsys.serving.runtime import HybridRuntime, zscore


@pytest.fixture
def runtime(tmp_path: Path) -> HybridRuntime:
    write_fixture_bundle(tmp_path / "bundle")
    return HybridRuntime.load(tmp_path / "bundle")


def test_every_candidate_is_ranked_and_unknown_items_are_last(runtime: HybridRuntime) -> None:
    candidates = [105, 999, 101, 103, 998]
    result = runtime.score(1, candidates, history=(101,))
    assert sorted(r.product_id for r in result.rankings) == sorted(candidates)
    assert [r.rank for r in result.rankings] == [1, 2, 3, 4, 5]
    assert [r.product_id for r in result.rankings[-2:]] == [998, 999]
    assert result.fallback_items == (998, 999)
    assert all(np.isfinite(r.score) for r in result.rankings)


def test_fusion_matches_zscore_formula(runtime: HybridRuntime) -> None:
    candidates = list(FIXTURE_ITEM_IDS)
    result = runtime.score(2, candidates, history=(101, 104), context_product_id=106)
    deep = runtime._items64 @ runtime.user_vector(2, [0, 3])
    rule = runtime.rule_scores({0, 3, 5})
    expected = zscore(deep) + runtime.rule_weight_lambda * zscore(rule)
    by_id = {r.product_id: r.score for r in result.rankings}
    assert np.allclose([by_id[p] for p in candidates], expected)


def test_context_product_moves_rule_partner_up(runtime: HybridRuntime) -> None:
    candidates = list(FIXTURE_ITEM_IDS)
    base = {r.product_id: r.score for r in runtime.score(None, candidates).rankings}
    boosted = {
        r.product_id: r.score
        for r in runtime.score(None, candidates, context_product_id=104).rankings
    }
    assert boosted[105] > base[105]


def test_unknown_user_uses_mean_embedding(runtime: HybridRuntime) -> None:
    expected = runtime.arrays.user_embedding.mean(axis=0)
    assert np.allclose(runtime._mean_user, expected, atol=1e-6)
    assert not runtime.score(424242, [101, 102]).known_user


def test_ties_break_by_ascending_id(runtime: HybridRuntime) -> None:
    result = runtime.score(None, [900, 800, 700])
    assert [r.product_id for r in result.rankings] == [700, 800, 900]


def test_bundle_history_returns_raw_ids(runtime: HybridRuntime) -> None:
    assert runtime.bundle_history(1) == (101, 104)
    assert runtime.bundle_history(77) is None


def test_explain_no_history_or_context_never_sets_because(runtime: HybridRuntime) -> None:
    candidates = list(FIXTURE_ITEM_IDS)
    result = runtime.score(None, candidates, history=(), context_product_id=None, explain=True)
    for row in result.rankings:
        assert row.deep_z is not None
        assert row.rule_z == 0.0
        assert row.because_product_id is None
        assert row.because_kind is None


def test_explain_parity_matches_unexplained_and_legacy_formula(runtime: HybridRuntime) -> None:
    candidates = list(FIXTURE_ITEM_IDS)
    cases = [
        (None, (), None),
        (None, (), 104),
        (1, (101, 104), None),
        (2, (101, 104), 106),
    ]
    for user_id, history, context_id in cases:
        base = runtime.score(user_id, candidates, history=history, context_product_id=context_id)
        explained = runtime.score(
            user_id,
            candidates,
            history=history,
            context_product_id=context_id,
            explain=True,
        )
        assert [r.product_id for r in explained.rankings] == [r.product_id for r in base.rankings]
        base_map = {r.product_id: r.score for r in base.rankings}
        for row in explained.rankings:
            assert abs(row.score - base_map[row.product_id]) <= 1e-12

        # Re-implement the legacy pre-Phase-1 formula directly inside the test (R3).
        dense_history = sorted({runtime.item_index[p] for p in history if p in runtime.item_index})
        dense_candidates = np.asarray([runtime.item_index[p] for p in candidates], dtype=np.int64)
        user_vec = runtime.user_vector(user_id, dense_history)
        legacy_deep = runtime._items64[dense_candidates] @ user_vec
        legacy_contexts = set(dense_history)
        if context_id is not None and context_id in runtime.item_index:
            legacy_contexts.add(runtime.item_index[context_id])
        legacy_rule = runtime.rule_scores(legacy_contexts)[dense_candidates]
        legacy_fused = zscore(legacy_deep) + runtime.rule_weight_lambda * zscore(legacy_rule)
        legacy_ranked = sorted(
            [(float(score), pid) for pid, score in zip(candidates, legacy_fused, strict=True)],
            key=lambda item: (-item[0], item[1]),
        )
        assert [r.product_id for r in explained.rankings] == [pid for _, pid in legacy_ranked]
        for pid, expected_score in zip(candidates, legacy_fused, strict=True):
            assert abs(base_map[pid] - float(expected_score)) <= 1e-12


def test_explain_attribution_context_vs_history_and_oov(runtime: HybridRuntime) -> None:
    # In fixture.py: item 101 (idx 0) -> 102 (0.6), 103 (0.2); item 104 (idx 3) -> 105 (0.9);
    # item 106 (idx 5) -> 101 (0.3), 107 (0.5).
    candidates = [102, 105, 107, 9999]
    result = runtime.score(
        1,
        candidates,
        history=(101,),
        context_product_ids=[104, 106],
        explain=True,
    )
    by_id = {r.product_id: r for r in result.rankings}
    assert by_id[102].because_product_id == 101
    assert by_id[102].because_kind == "history"
    assert by_id[105].because_product_id == 104
    assert by_id[105].because_kind == "context"
    assert by_id[107].because_product_id == 106
    assert by_id[107].because_kind == "context"
    assert by_id[9999].deep_z is None
    assert by_id[9999].rule_z is None
    assert by_id[9999].because_product_id is None
    assert by_id[9999].because_kind is None


def test_exclude_history_omits_purchased_items_while_using_history_context(
    runtime: HybridRuntime,
) -> None:
    # In fixture.py: item 104 (idx 3) -> 105 (0.9) via co-purchase rule.
    candidates = [101, 102, 104, 105, 555]
    result = runtime.score(
        1,
        candidates,
        history=(101, 104),
        explain=True,
        exclude_history=True,
    )
    ranked_ids = [r.product_id for r in result.rankings]
    assert 101 not in ranked_ids
    assert 104 not in ranked_ids
    assert set(ranked_ids) == {102, 105, 555}
    assert [r.rank for r in result.rankings] == [1, 2, 3]
    assert result.history_items_used == 2
    by_id = {r.product_id: r for r in result.rankings}
    assert by_id[105].because_product_id == 104
    assert by_id[105].because_kind == "history"
    assert result.fallback_items == (555,)
