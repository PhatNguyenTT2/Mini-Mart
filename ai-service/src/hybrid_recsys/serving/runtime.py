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
    deep_z: float | None = None
    rule_z: float | None = None
    because_product_id: int | None = None
    because_kind: str | None = None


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

    def rule_scores_with_attribution(
        self, contexts: Iterable[int], explicit_contexts: set[int]
    ) -> tuple[NDArray[np.float64], NDArray[np.int64], NDArray[np.float64]]:
        a = self.arrays
        num_items = len(a.raw_item_ids)
        result = np.zeros(num_items, dtype=np.float64)
        best_conf = np.zeros(num_items, dtype=np.float64)
        best_ctx = np.full(num_items, -1, dtype=np.int64)
        for context in sorted(set(contexts)):
            first, last = int(a.rule_offsets[context]), int(a.rule_offsets[context + 1])
            if first >= last:
                continue
            cands = a.rule_candidates[first:last]
            confs = a.rule_confidences[first:last]
            np.add.at(result, cands, confs)
            ctx_is_explicit = context in explicit_contexts
            ctx_raw_id = int(a.raw_item_ids[context])
            for cand_raw, conf_raw in zip(cands, confs, strict=True):
                cand = int(cand_raw)
                conf = float(conf_raw)
                if conf <= 0.0:
                    continue
                prev_conf = float(best_conf[cand])
                prev_ctx = int(best_ctx[cand])
                if conf > prev_conf:
                    best_conf[cand] = conf
                    best_ctx[cand] = context
                elif conf == prev_conf and prev_ctx >= 0:
                    prev_is_explicit = prev_ctx in explicit_contexts
                    prev_raw_id = int(a.raw_item_ids[prev_ctx])
                    if (ctx_is_explicit and not prev_is_explicit) or (
                        ctx_is_explicit == prev_is_explicit and ctx_raw_id < prev_raw_id
                    ):
                        best_ctx[cand] = context
        return result, best_ctx, best_conf

    def rules_for(
        self, product_id: int, *, allowed: set[int] | None = None
    ) -> list[tuple[int, float]]:
        """Return co-purchase rule targets for ``product_id`` sorted by confidence desc."""
        index = self.item_index.get(product_id)
        if index is None:
            return []
        a = self.arrays
        first, last = int(a.rule_offsets[index]), int(a.rule_offsets[index + 1])
        if first >= last:
            return []
        items: list[tuple[int, float]] = []
        for cand_idx, conf in zip(
            a.rule_candidates[first:last], a.rule_confidences[first:last], strict=True
        ):
            raw_id = int(a.raw_item_ids[int(cand_idx)])
            score = float(conf)
            if raw_id == product_id or score <= 0.0:
                continue
            if allowed is not None and raw_id not in allowed:
                continue
            items.append((raw_id, score))
        items.sort(key=lambda row: (-row[1], row[0]))
        return items

    def similar_items(
        self, product_id: int, k: int, allowed: set[int] | None = None
    ) -> list[tuple[int, float]]:
        """Return top-k cosine neighbors of ``product_id`` using L2-normalized item vectors."""
        if k <= 0:
            return []
        index = self.item_index.get(product_id)
        if index is None:
            return []
        sims = np.clip(self._items64 @ self._items64[index], -1.0, 1.0)
        if allowed is None:
            pool_dense = np.arange(len(self.arrays.raw_item_ids), dtype=np.int64)
            pool_dense = pool_dense[pool_dense != index]
        else:
            pool_dense = np.asarray(
                sorted(
                    {
                        self.item_index[p]
                        for p in allowed
                        if p in self.item_index and p != product_id
                    }
                ),
                dtype=np.int64,
            )
        if pool_dense.size == 0:
            return []
        pool_sims = sims[pool_dense]
        if pool_dense.size > k:
            kth_idx = int(np.argpartition(-pool_sims, k - 1)[k - 1])
            kth_val = float(pool_sims[kth_idx])
            mask = pool_sims >= kth_val
            pool_dense = pool_dense[mask]
            pool_sims = pool_sims[mask]
        ranked = [
            (int(self.arrays.raw_item_ids[int(dense_idx)]), float(sim))
            for dense_idx, sim in zip(pool_dense, pool_sims, strict=True)
        ]
        ranked.sort(key=lambda row: (-row[1], row[0]))
        return ranked[:k]

    def score(
        self,
        user_id: int | None,
        candidates: Sequence[int],
        *,
        history: Iterable[int] = (),
        context_product_id: int | None = None,
        context_product_ids: Sequence[int] = (),
        explain: bool = False,
        exclude_history: bool = False,
    ) -> ScoreResult:
        """Rank candidates; ids outside the catalog are ranked last.

        History items are omitted only when exclude_history=True.
        """
        history_items = tuple(history)
        dense_history = sorted({self.item_index[p] for p in history_items if p in self.item_index})
        if exclude_history and history_items:
            excluded_raw = set(history_items)
            effective_candidates = [p for p in candidates if p not in excluded_raw]
        else:
            effective_candidates = candidates
        known = [(p, self.item_index[p]) for p in effective_candidates if p in self.item_index]
        unknown = [p for p in effective_candidates if p not in self.item_index]
        scored: list[
            tuple[float, int, bool, float | None, float | None, int | None, str | None]
        ] = []
        if known:
            dense = np.asarray([i for _, i in known], dtype=np.int64)
            user = self.user_vector(user_id, dense_history)
            if dense.size > len(self._items64) // 4:
                deep = (self._items64 @ user)[dense]
            else:
                deep = self._items64[dense] @ user
            explicit_contexts = {
                self.item_index[p]
                for p in (*context_product_ids, context_product_id)
                if p is not None and p in self.item_index
            }
            contexts = set(dense_history) | explicit_contexts
            if explain:
                full_rule, best_ctx, best_conf = self.rule_scores_with_attribution(
                    contexts, explicit_contexts
                )
                rule = full_rule[dense]
            else:
                rule = self.rule_scores(contexts)[dense]
            z_deep = zscore(deep)
            z_rule = zscore(rule)
            fused = z_deep + self.rule_weight_lambda * z_rule
            if explain:
                for (p, dense_idx), s, dz, rz in zip(known, fused, z_deep, z_rule, strict=True):
                    because_pid: int | None = None
                    because_kind: str | None = None
                    if best_ctx[dense_idx] >= 0 and float(best_conf[dense_idx]) > 0.0:
                        ctx_idx = int(best_ctx[dense_idx])
                        because_pid = int(self.arrays.raw_item_ids[ctx_idx])
                        because_kind = "context" if ctx_idx in explicit_contexts else "history"
                    scored.append(
                        (float(s), p, True, float(dz), float(rz), because_pid, because_kind)
                    )
            else:
                scored = [
                    (float(s), p, True, None, None, None, None)
                    for (p, _), s in zip(known, fused, strict=True)
                ]
        floor = min((row[0] for row in scored), default=0.0) - 1.0
        scored += [(floor, p, False, None, None, None, None) for p in unknown]
        scored.sort(key=lambda row: (-row[0], row[1]))
        rankings = tuple(
            ScoredCandidate(
                product_id=p,
                rank=r,
                score=s,
                in_catalog=k,
                deep_z=dz,
                rule_z=rz,
                because_product_id=bpid,
                because_kind=bkind,
            )
            for r, (s, p, k, dz, rz, bpid, bkind) in enumerate(scored, start=1)
        )
        return ScoreResult(
            rankings=rankings,
            known_user=user_id is not None and user_id in self.user_index,
            history_items_used=len(dense_history),
            fallback_items=tuple(sorted(unknown)),
        )
