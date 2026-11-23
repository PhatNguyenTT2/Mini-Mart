"""Numpy serving bundle: export from a two-tower state dict and verify on load.

Layout of a bundle directory::

    item_vectors.npy    float32 [N, d]  L2-normalized item-tower outputs
    user_embedding.npy  float32 [U, d]
    user_tower.npz      W1 [h, 2d], b1 [h], W2 [d, h], b2 [d]  (torch Linear layout)
    history.npz         offsets int64 [U+1], items int64 [*]  known item history per user
    rules/              pair-rule table files (rule_offsets, candidate_ids, confidences, ...)
    mappings.json       store_id, raw_item_ids [N], raw_user_ids [U]
    fusion.json         rule_weight_lambda
    manifest.json       SHA-256 of every file above, bundle_id, model_version, source

Exporting needs only numpy, so a fixture bundle can be built without torch.
"""

from __future__ import annotations

import hashlib
import json
import math
import shutil
from collections.abc import Mapping, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import numpy as np
from numpy.typing import NDArray

from hybrid_recsys.errors import IntegrityError

SCHEMA_VERSION = "hybrid-serving-bundle/1"
RULE_FILES = ("rule_offsets.npy", "candidate_ids.npy", "confidences.npy")
_ERF = np.vectorize(math.erf, otypes=[np.float64])


def gelu(values: NDArray[Any]) -> NDArray[np.float64]:
    """Exact (erf) GELU, the torch default."""
    x = np.asarray(values, dtype=np.float64)
    return 0.5 * x * (1.0 + _ERF(x / math.sqrt(2.0)))


def l2_normalize(values: NDArray[Any], eps: float = 1e-12) -> NDArray[np.float64]:
    x = np.asarray(values, dtype=np.float64)
    norm = np.linalg.norm(x, axis=-1, keepdims=True)
    return x / np.maximum(norm, eps)


def _array(state: Mapping[str, Any], name: str) -> NDArray[Any]:
    if name not in state:
        raise IntegrityError(f"state dict is missing {name}")
    value = state[name]
    if hasattr(value, "detach"):
        value = value.detach().cpu().numpy()
    return np.asarray(value)


def item_vectors_from_state(state: Mapping[str, Any]) -> NDArray[np.float32]:
    """Encode every catalog item with the item tower (no torch required)."""
    text = _array(state, "frozen_text_embeddings").astype(np.float64)
    categories = _array(state, "frozen_category_ids").astype(np.int64)
    item_emb = _array(state, "item_embedding.weight").astype(np.float64)
    cat_emb = _array(state, "category_embedding.weight").astype(np.float64)
    raw = np.concatenate((item_emb, text, cat_emb[categories]), axis=1)
    hidden = gelu(raw @ _array(state, "item_tower.0.weight").T + _array(state, "item_tower.0.bias"))
    out = hidden @ _array(state, "item_tower.2.weight").T + _array(state, "item_tower.2.bias")
    return l2_normalize(out).astype(np.float32)


def _sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1 << 20), b""):
            digest.update(block)
    return digest.hexdigest()


def _write_json(path: Path, value: Any) -> None:
    path.write_text(json.dumps(value, indent=1, sort_keys=True) + "\n", encoding="utf-8")


def _pack_history(
    histories: Sequence[Sequence[int]], num_items: int
) -> tuple[NDArray[np.int64], NDArray[np.int64]]:
    offsets = np.zeros(len(histories) + 1, dtype=np.int64)
    items: list[int] = []
    for index, history in enumerate(histories):
        unique = sorted({int(item) for item in history})
        if unique and (unique[0] < 0 or unique[-1] >= num_items):
            raise IntegrityError("history item outside the catalog")
        items.extend(unique)
        offsets[index + 1] = len(items)
    return offsets, np.asarray(items, dtype=np.int64)


def export_bundle(
    state: Mapping[str, Any],
    *,
    raw_item_ids: Sequence[int],
    raw_user_ids: Sequence[int],
    histories: Sequence[Sequence[int]],
    rules_root: Path,
    store_id: int,
    rule_weight_lambda: float,
    out: Path,
    model_version: str,
    source: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Write a bundle to ``out`` (must not exist) and return its manifest.

    ``histories[u]`` holds dense item indices for user index ``u``; ``rules_root`` is a
    pair-rule table over the same dense catalog.
    """
    out = Path(out)
    if out.exists():
        raise IntegrityError(f"bundle directory already exists: {out}")
    items = item_vectors_from_state(state)
    users = _array(state, "user_embedding.weight").astype(np.float32)
    w1 = _array(state, "user_tower.0.weight").astype(np.float32)
    b1 = _array(state, "user_tower.0.bias").astype(np.float32)
    w2 = _array(state, "user_tower.2.weight").astype(np.float32)
    b2 = _array(state, "user_tower.2.bias").astype(np.float32)
    if len(raw_item_ids) != items.shape[0] or len(set(raw_item_ids)) != len(raw_item_ids):
        raise IntegrityError("raw_item_ids do not match the item catalog")
    if len(raw_user_ids) != users.shape[0] or len(set(raw_user_ids)) != len(raw_user_ids):
        raise IntegrityError("raw_user_ids do not match the user embedding")
    if len(histories) != users.shape[0]:
        raise IntegrityError("one history per user is required")
    if not math.isfinite(rule_weight_lambda) or rule_weight_lambda < 0:
        raise IntegrityError("rule_weight_lambda must be a finite non-negative number")
    rules_manifest = json.loads((Path(rules_root) / "manifest.json").read_text(encoding="utf-8"))
    if int(rules_manifest["num_items"]) != items.shape[0]:
        raise IntegrityError("rule table catalog size differs from the item catalog")

    out.mkdir(parents=True)
    try:
        np.save(out / "item_vectors.npy", items)
        np.save(out / "user_embedding.npy", users)
        np.savez(out / "user_tower.npz", W1=w1, b1=b1, W2=w2, b2=b2)
        offsets, packed = _pack_history(histories, items.shape[0])
        np.savez(out / "history.npz", offsets=offsets, items=packed)
        (out / "rules").mkdir()
        for name in ("manifest.json", *RULE_FILES):
            shutil.copyfile(Path(rules_root) / name, out / "rules" / name)
        _write_json(
            out / "mappings.json",
            {
                "store_id": int(store_id),
                "raw_item_ids": [int(v) for v in raw_item_ids],
                "raw_user_ids": [int(v) for v in raw_user_ids],
            },
        )
        _write_json(out / "fusion.json", {"rule_weight_lambda": float(rule_weight_lambda)})
        files = {
            path.relative_to(out).as_posix(): _sha256(path)
            for path in sorted(out.rglob("*"))
            if path.is_file()
        }
        content = hashlib.sha256(json.dumps(files, sort_keys=True).encode("utf-8")).hexdigest()
        manifest = {
            "schema_version": SCHEMA_VERSION,
            "bundle_id": content[:16],
            "content_sha256": content,
            "model_version": model_version,
            "store_id": int(store_id),
            "num_items": int(items.shape[0]),
            "num_users": int(users.shape[0]),
            "dimension": int(items.shape[1]),
            "files": files,
            "source": dict(source or {}),
        }
        _write_json(out / "manifest.json", manifest)
    except BaseException:
        shutil.rmtree(out, ignore_errors=True)
        raise
    verify_bundle(out)
    return manifest


@dataclass(frozen=True)
class BundleArrays:
    manifest: dict[str, Any]
    item_vectors: NDArray[np.float32]
    user_embedding: NDArray[np.float32]
    w1: NDArray[np.float32]
    b1: NDArray[np.float32]
    w2: NDArray[np.float32]
    b2: NDArray[np.float32]
    history_offsets: NDArray[np.int64]
    history_items: NDArray[np.int64]
    rule_offsets: NDArray[np.int64]
    rule_candidates: NDArray[np.int64]
    rule_confidences: NDArray[np.float32]
    store_id: int
    raw_item_ids: tuple[int, ...]
    raw_user_ids: tuple[int, ...]
    rule_weight_lambda: float


def _load_npy(path: Path) -> NDArray[Any]:
    return np.load(path, allow_pickle=False)


def verify_bundle(path: Path) -> BundleArrays:
    """Check hashes, shapes, dtypes and mapping consistency; return the loaded arrays."""
    root = Path(path)
    manifest_path = root / "manifest.json"
    if not manifest_path.is_file():
        raise IntegrityError(f"bundle manifest not found: {manifest_path}")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    if manifest.get("schema_version") != SCHEMA_VERSION:
        raise IntegrityError("unsupported bundle schema")
    files: dict[str, str] = manifest["files"]
    present = {p.relative_to(root).as_posix() for p in root.rglob("*") if p.is_file()} - {
        "manifest.json"
    }
    if present != set(files):
        raise IntegrityError("bundle file set differs from the manifest")
    for name, expected in files.items():
        if _sha256(root / name) != expected:
            raise IntegrityError(f"bundle file hash mismatch: {name}")
    content = hashlib.sha256(json.dumps(files, sort_keys=True).encode("utf-8")).hexdigest()
    if content != manifest["content_sha256"]:
        raise IntegrityError("bundle content hash mismatch")

    items = _load_npy(root / "item_vectors.npy")
    users = _load_npy(root / "user_embedding.npy")
    with np.load(root / "user_tower.npz", allow_pickle=False) as tower:
        w1, b1, w2, b2 = (np.asarray(tower[k]) for k in ("W1", "b1", "W2", "b2"))
    with np.load(root / "history.npz", allow_pickle=False) as history:
        offsets, packed = np.asarray(history["offsets"]), np.asarray(history["items"])
    rule_offsets = _load_npy(root / "rules" / "rule_offsets.npy")
    rule_candidates = _load_npy(root / "rules" / "candidate_ids.npy")
    rule_confidences = _load_npy(root / "rules" / "confidences.npy").astype(np.float32)
    mappings = json.loads((root / "mappings.json").read_text(encoding="utf-8"))
    fusion = json.loads((root / "fusion.json").read_text(encoding="utf-8"))

    n, d = items.shape if items.ndim == 2 else (0, 0)
    u = users.shape[0] if users.ndim == 2 else 0
    float_arrays = (items, users, w1, b1, w2, b2, rule_confidences)
    checks = (
        n > 0 and u > 0,
        all(a.dtype == np.float32 and np.isfinite(a).all() for a in float_arrays),
        users.shape == (u, d),
        w1.ndim == 2 and w1.shape[1] == 2 * d and b1.shape == (w1.shape[0],),
        w2.shape == (d, w1.shape[0]) and b2.shape == (d,),
        np.allclose(np.linalg.norm(items, axis=1), 1.0, atol=1e-4),
        offsets.dtype == np.int64 and offsets.shape == (u + 1,),
        packed.dtype == np.int64 and int(offsets[-1]) == packed.shape[0],
        bool(np.all(np.diff(offsets) >= 0)),
        packed.size == 0 or (int(packed.min()) >= 0 and int(packed.max()) < n),
        rule_offsets.shape == (n + 1,) and int(rule_offsets[-1]) == rule_candidates.shape[0],
        rule_confidences.shape == rule_candidates.shape,
        rule_candidates.size == 0
        or (int(rule_candidates.min()) >= 0 and int(rule_candidates.max()) < n),
        len(mappings["raw_item_ids"]) == n == len(set(mappings["raw_item_ids"])),
        len(mappings["raw_user_ids"]) == u == len(set(mappings["raw_user_ids"])),
        manifest["num_items"] == n and manifest["num_users"] == u,
        int(mappings["store_id"]) == int(manifest["store_id"]),
        math.isfinite(float(fusion["rule_weight_lambda"])),
    )
    if not all(checks):
        failed = [i for i, ok in enumerate(checks) if not ok]
        raise IntegrityError(f"bundle structure check failed: {failed}")
    return BundleArrays(
        manifest=manifest,
        item_vectors=items,
        user_embedding=users,
        w1=w1,
        b1=b1,
        w2=w2,
        b2=b2,
        history_offsets=offsets,
        history_items=packed,
        rule_offsets=rule_offsets.astype(np.int64, copy=False),
        rule_candidates=rule_candidates.astype(np.int64, copy=False),
        rule_confidences=rule_confidences,
        store_id=int(mappings["store_id"]),
        raw_item_ids=tuple(int(v) for v in mappings["raw_item_ids"]),
        raw_user_ids=tuple(int(v) for v in mappings["raw_user_ids"]),
        rule_weight_lambda=float(fusion["rule_weight_lambda"]),
    )
