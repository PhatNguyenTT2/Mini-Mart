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
