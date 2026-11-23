"""Export a serving bundle from a trained Deep checkpoint of the research pipeline.

    python tools/export_bundle.py --config <pipeline config.json> --seed 42 --store-id 1 --out DIR

Reads ``<work_root>/validation/deep-s<seed>/best.pt`` (or ``--checkpoint``), lambda from
``<work_root>/freeze.json`` (or ``--lambda``), raw ids and TRAIN+VAL history from the snapshot.
Needs the ``train`` extra (torch) only to read the checkpoint.
"""

from __future__ import annotations

import argparse
import json
from pathlib import Path

from hybrid_recsys.hashing import sha256_file
from hybrid_recsys.serving.bundle import export_bundle
from hybrid_recsys.training.inputs import FeatureIdentity, load_pipeline_inputs


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__.splitlines()[0])
    parser.add_argument("--config", required=True, type=Path)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--store-id", type=int, required=True)
    parser.add_argument("--out", required=True, type=Path)
    parser.add_argument("--checkpoint", type=Path)
    parser.add_argument("--lambda", dest="rule_lambda", type=float)
    parser.add_argument("--model-version", default=None)
    args = parser.parse_args()

    import torch

    config_path = args.config.resolve()
    raw = json.loads(config_path.read_text(encoding="utf-8"))

    def resolve(value: str) -> Path:
        path = Path(value).expanduser()
        return path if path.is_absolute() else (config_path.parent / path).resolve()

    snapshot_root, feature_root = resolve(raw["snapshot_root"]), resolve(raw["feature_root"])
    rules_root, work_root = resolve(raw["rules_root"]), resolve(raw["work_root"])
    inputs = load_pipeline_inputs(
        snapshot_root,
        feature_root,
        dataset_id=raw.get("dataset_id"),
        identity=FeatureIdentity(**raw.get("feature_identity", {})),
    )
    checkpoint = args.checkpoint or work_root / "validation" / f"deep-s{args.seed}" / "best.pt"
    rule_lambda = args.rule_lambda
    freeze = work_root / "freeze.json"
    if rule_lambda is None:
        if not freeze.exists():
            raise SystemExit("no freeze.json; pass --lambda")
        rule_lambda = float(json.loads(freeze.read_text(encoding="utf-8"))["selected"]["lambda"])
    state = torch.load(checkpoint, map_location="cpu", weights_only=True)

    snapshot = inputs.snapshot
    histories: list[set[int]] = [set() for _ in snapshot.raw_user_ids]
    for split in ("train", "val"):
        for event in snapshot.events_by_split[split]:
            if event.item_id in inputs.item_id_map:
                histories[event.user_id].add(inputs.item_id_map[event.item_id])
    manifest = export_bundle(
        state,
        raw_item_ids=inputs.validation_protocol.raw_item_ids,
        raw_user_ids=[int(v) for v in snapshot.raw_user_ids],
        histories=[sorted(h) for h in histories],
        rules_root=rules_root,
        store_id=args.store_id,
        rule_weight_lambda=rule_lambda,
        out=args.out,
        model_version=args.model_version or f"hybrid-deep-s{args.seed}",
        source={
            "dataset_id": snapshot.manifest.dataset_id,
            "checkpoint_sha256": sha256_file(checkpoint),
            "rules_manifest_sha256": sha256_file(rules_root / "manifest.json"),
            "freeze_sha256": sha256_file(freeze) if freeze.exists() else None,
            "seed": args.seed,
        },
    )
    print(
        json.dumps(
            {k: manifest[k] for k in ("bundle_id", "model_version", "num_items", "num_users")}
        )
    )


if __name__ == "__main__":
    main()
