"""Numpy-only Hybrid scorer: z(deep) + lambda * z(rule) over the requested candidates."""

from __future__ import annotations

from collections.abc import Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray

from hybrid_recsys.serving.bundle import BundleArrays, gelu, l2_normalize, verify_bundle


@dataclass(frozen=True)
class ScoredCandidate:
    product_id: int
    rank: int
    score: float
    in_catalog: bool


@dataclass(frozen=True)
class ScoreResult:
    rankings: tuple[ScoredCandidate, ...]
    known_user: bool
    history_items_used: int
    fallback_items: tuple[int, ...]


def zscore(values: NDArray[Any]) -> NDArray[np.float64]:
    x = np.asarray(values, dtype=np.float64)
    if x.size == 0:
        return x
    deviation = float(np.std(x))
    if not np.isfinite(deviation) or deviation <= 0.0:
        return np.zeros_like(x)
    return (x - float(np.mean(x))) / deviation


class HybridRuntime:
    def __init__(self, arrays: BundleArrays) -> None:
        self.arrays = arrays
        self.manifest = arrays.manifest
        self.store_id = arrays.store_id
        self.rule_weight_lambda = arrays.rule_weight_lambda
        self.item_index = {raw: i for i, raw in enumerate(arrays.raw_item_ids)}
        self.user_index = {raw: i for i, raw in enumerate(arrays.raw_user_ids)}
        self._mean_user = arrays.user_embedding.astype(np.float64).mean(axis=0)
        self._items64 = arrays.item_vectors.astype(np.float64)

    @classmethod
    def load(cls, path: Path) -> HybridRuntime:
        return cls(verify_bundle(path))

    @property
    def model_version(self) -> str:
        return str(self.manifest["model_version"])

    @property
    def bundle_id(self) -> str:
        return str(self.manifest["bundle_id"])

    def bundle_history(self, user_id: int | None) -> tuple[int, ...] | None:
        """Raw product ids the bundle knows for ``user_id``; None for an unknown user."""
        if user_id is None or user_id not in self.user_index:
            return None
        index = self.user_index[user_id]
        offsets = self.arrays.history_offsets
        dense = self.arrays.history_items[offsets[index] : offsets[index + 1]]
        return tuple(self.arrays.raw_item_ids[int(i)] for i in dense)

    def user_vector(self, user_id: int | None, history: Sequence[int]) -> NDArray[np.float64]:
        """``history`` holds dense item indices."""
        if user_id is not None and user_id in self.user_index:
            embedding = self.arrays.user_embedding[self.user_index[user_id]].astype(np.float64)
        else:
            embedding = self._mean_user
        if len(history):
            mean_history = self._items64[np.asarray(history, dtype=np.int64)].mean(axis=0)
        else:
            mean_history = np.zeros_like(embedding)
        raw = np.concatenate((embedding, mean_history))
        a = self.arrays
        hidden = gelu(a.w1.astype(np.float64) @ raw + a.b1)
        return l2_normalize(a.w2.astype(np.float64) @ hidden + a.b2)

    def rule_scores(self, contexts: Iterable[int]) -> NDArray[np.float64]:
        a = self.arrays
        result = np.zeros(len(a.raw_item_ids), dtype=np.float64)
        for context in sorted(set(contexts)):
            first, last = int(a.rule_offsets[context]), int(a.rule_offsets[context + 1])
            if first < last:
                np.add.at(result, a.rule_candidates[first:last], a.rule_confidences[first:last])
        return result

    def score(
        self,
        user_id: int | None,
        candidates: Sequence[int],
        *,
        history: Iterable[int] = (),
        context_product_id: int | None = None,
    ) -> ScoreResult:
        """Rank every candidate; ids outside the catalog are ranked last, never dropped."""
        dense_history = sorted({self.item_index[p] for p in history if p in self.item_index})
        known = [(p, self.item_index[p]) for p in candidates if p in self.item_index]
        unknown = [p for p in candidates if p not in self.item_index]
        scored: list[tuple[float, int, bool]] = []
        if known:
            dense = np.asarray([i for _, i in known], dtype=np.int64)
            user = self.user_vector(user_id, dense_history)
            if dense.size > len(self._items64) // 4:
                deep = (self._items64 @ user)[dense]
            else:
                deep = self._items64[dense] @ user
            contexts = set(dense_history)
            if context_product_id is not None and context_product_id in self.item_index:
                contexts.add(self.item_index[context_product_id])
            rule = self.rule_scores(contexts)[dense]
            fused = zscore(deep) + self.rule_weight_lambda * zscore(rule)
            scored = [(float(s), p, True) for (p, _), s in zip(known, fused, strict=True)]
        floor = min((s for s, _, _ in scored), default=0.0) - 1.0
        scored += [(floor, p, False) for p in unknown]
        scored.sort(key=lambda row: (-row[0], row[1]))
        rankings = tuple(
            ScoredCandidate(product_id=p, rank=r, score=s, in_catalog=k)
            for r, (s, p, k) in enumerate(scored, start=1)
        )
        return ScoreResult(
            rankings=rankings,
            known_user=user_id is not None and user_id in self.user_index,
            history_items_used=len(dense_history),
            fallback_items=tuple(sorted(unknown)),
        )
