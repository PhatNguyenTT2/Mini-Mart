from __future__ import annotations

import sys
from pathlib import Path

TOOLS_DIR = Path(__file__).resolve().parents[1] / "tools"
if str(TOOLS_DIR) not in sys.path:
    sys.path.insert(0, str(TOOLS_DIR))

import forecast_eval  # noqa: E402

from tests.test_insights_forecast import _make_snapshot  # noqa: E402


def test_forecast_eval_is_byte_identical_and_contains_required_sections(tmp_path: Path) -> None:
    snap = _make_snapshot(
        num_complete_weeks=12,
        include_incomplete_head=True,
        include_incomplete_tail=True,
        include_trap_and_demo=True,
    )
    out_a = tmp_path / "run-a"
    out_b = tmp_path / "run-b"

    payload_a = forecast_eval.evaluate_forecast_from_snapshot(snap, out_dir=out_a)
    forecast_eval.evaluate_forecast_from_snapshot(snap, out_dir=out_b)

    assert (out_a / "forecast_eval.json").read_bytes() == (
        out_b / "forecast_eval.json"
    ).read_bytes()
    assert (out_a / "forecast_eval.md").read_bytes() == (out_b / "forecast_eval.md").read_bytes()

    md_text = (out_a / "forecast_eval.md").read_text(encoding="utf-8")
    assert "## Đặc điểm dữ liệu" in md_text
    assert "## Primary Evaluation — Category Level (WAPE & MASE)" in md_text
    assert "## Secondary Evaluation — Product Level (Sparse Weekly Series)" in md_text
    assert "## T3 Product Uncertainty Verification" in md_text
    assert "SP từng có bán" in md_text
    assert "Product-weeks có bán (y > 0)" in md_text
    assert "Module dự báo được trình bày như một pipeline có kiểm định nhân quả" in md_text
    assert "`semantic_trap`" in md_text
    assert payload_a["window_meta"]["as_of_sales"] == "2026-09-30"


def test_forecast_eval_marks_zero_diff_naive_mase_as_na(tmp_path: Path) -> None:
    snap = _make_snapshot(num_complete_weeks=12, constant_units_per_week=5)
    forecast_eval.evaluate_forecast_from_snapshot(snap, out_dir=tmp_path / "const")
    md_text = (tmp_path / "const" / "forecast_eval.md").read_text(encoding="utf-8")
    assert "| n/a |" in md_text
