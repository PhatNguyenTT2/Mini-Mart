# Training and exporting a serving bundle

1. **Export data.** Export delivered and paid orders of one store from the order DB into the
   canonical snapshot (`train/val/test.jsonl`, `items.jsonl`, `users.jsonl`, `manifest.json`).
   Raw ids must be the DB `product_id` / `customer_id`. Until enough real orders exist, use the
   materialized store-1 benchmark data, which is generated from the Mini-Mart catalog and uses real product ids.
2. **Features and rules.** Build `features/` (`raw_item_ids.npy`, `text_embeddings.npy`,
   `category_ids.npy`) and the pair-rule table `rules/` over the TRAIN catalog.
3. **Train.** On branch `paper`, run `pipeline/04_train_validate.py --config <cfg>` (units `deep`,
   `hybrid`), then `pipeline/05_freeze.py --config <cfg>`. This produces
   `<work_root>/validation/deep-s42/best.pt` and `<work_root>/freeze.json` (selected λ).
4. **Export** (needs the `train` extra for `torch.load`):

   ```bash
   python ai-service/tools/export_bundle.py --config <cfg> --seed 42 --store-id 1 \
       --out backend/.ai-model-bundle
   ```

   The export re-encodes every item with the item tower, stores the user tower as numpy weights,
   copies the rule table, writes `mappings.json`, `fusion.json` and a SHA-256 `manifest.json`, and
   runs `verify_bundle`. Use `--checkpoint` or `--lambda` to override the defaults.
5. **Serve.** Run `docker compose up -d ai-service`, then check `/health/ready` (`bundle_id`) and
   `/metrics`. In the chatbot logs, `using Fallback` must no longer appear.

To retrain from new orders, repeat from step 1. A bundle is immutable: export to a new directory
and repoint `AI_MODEL_BUNDLE_PATH`.
