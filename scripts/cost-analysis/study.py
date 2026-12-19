"""Assemble the cost study from measured inputs.

DESIGN BACKGROUND:
  The plugin compacts an idle session once its context exceeds a fixed
  200,000 tokens. Choosing that value trades context length per request against
  how often a summarising compaction call is paid for.

DESIGN RATIONALE:
  This module writes two artefacts: docs/cost-analysis/per-request.json (curve
  plus sensitivities) and the single-line chart. The arithmetic lives in
  sibling modules: pricing.py holds the tariff and per-call formulas, hits.py
  the measured cache lookup, trajectory.py the simulation, chart.py the figure.
  Here only the model inputs are bound to those functions, so every published
  number traces back to a measured field.

  Compaction cache hit share is a sensitivity, not an assumption: the
  compaction call normally follows an idle event with a cached prefix (0.98
  measured within 10 seconds), while a long gap drops it to the measured idle
  value or to zero.

EVIDENCE:
  docs/cost-analysis/summary.json holds the measured aggregates (first prompt,
  growth, peak share, observed compaction points).
  docs/cost-analysis/measurements.json holds the measured cache hit shares by
  request age, prompt size and idle gap; measure.py regenerates it.

DEPENDENCIES:
  loguru, Python standard library; matplotlib only through chart.py.
"""

import json
import math
import os
import re
from dataclasses import asdict
from pathlib import Path

from loguru import logger

from chart import draw_cost
from hits import flat_hit_model, load_hit_model
from pricing import blended_price
from trajectory import (
    COMPACTION_HIT_COLD,
    COMPACTION_HIT_WARM,
    DEFAULT_THRESHOLD,
    REQUESTS,
    per_request_point,
    sensitivity,
    simulate_components,
    threshold_grid,
)

ROOT = Path(__file__).resolve().parents[2]
SUMMARY = ROOT / "docs" / "cost-analysis" / "summary.json"
MEASUREMENTS = ROOT / "docs" / "cost-analysis" / "measurements.json"
CHART = ROOT / "docs" / "cost-analysis" / "cost-per-request-vs-threshold.png"
DATA = ROOT / "docs" / "cost-analysis" / "per-request.json"
LOG_DIR = ROOT / "log"

SUMMARY_TOKENS = 2_000  # ~7,716 characters observed for a compaction summary
SUMMARY_TOKENS_SENSITIVITY = 8_000

EXPONENT_LEADING_ZERO = re.compile(r"e([+-])0+(\d+)")


def write_json(path: Path, payload: dict) -> None:
    """Atomically replace ``path`` with the JSON form of ``payload``.

    Exponents are normalised (``e-05`` to ``e-5``) so the committed file also
    passes the repository's Prettier check without a second formatting pass.
    """
    text = EXPONENT_LEADING_ZERO.sub(r"e\1\2", json.dumps(payload, indent=2))
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(text + "\n")
    os.replace(tmp, path)


@logger.catch(reraise=True)
def main() -> None:
    """Regenerate the chart and the per-request summary from measurements."""
    LOG_DIR.mkdir(exist_ok=True)
    logger.add(
        str(LOG_DIR / "cost-analysis.{time:YYYYMMDDTHH}.log"),
        rotation="1 hour",
        enqueue=True,
    )

    summary = json.loads(SUMMARY.read_text())
    measured = summary["measured"]
    measurements = json.loads(MEASUREMENTS.read_text())
    start = measured["prompt_at_first_request"]["median"]
    growth_stats = measurements["growth"]["increments_all"]
    growth = growth_stats["median"]
    requests_to_1m = math.ceil((1_000_000 - start) / growth)
    peak_share = measured["peak_request_share"]
    price = blended_price(peak_share)
    # The post-compaction prompt level is measured, not assumed: the median
    # prompt right after an observed compaction in the session databases.
    compact_to = measured["observed_compaction_post_prompt"]["median"]

    hits = load_hit_model(measurements)
    idle_hit = measurements["cache"]["by_gap"][-1]["hit_share"]
    portfolio_hit = measurements["cache"]["portfolio_hit_share"]

    points = [
        per_request_point(
            threshold,
            start,
            growth,
            price,
            SUMMARY_TOKENS,
            compact_to,
            hits,
        )
        for threshold in threshold_grid()
    ]
    selected = per_request_point(
        DEFAULT_THRESHOLD,
        start,
        growth,
        price,
        SUMMARY_TOKENS,
        compact_to,
        hits,
    )

    no_compaction = simulate_components(
        requests_to_1m,
        start,
        growth,
        None,
        0,
        price,
        SUMMARY_TOKENS,
        hits,
    )[0]

    growth_sensitivity = {}
    for label, value in (
        ("p25_growth", growth_stats["p25"]),
        ("p75_growth", growth_stats["p75"]),
    ):
        growth_sensitivity[label] = asdict(
            sensitivity(start, value, price, SUMMARY_TOKENS, compact_to, hits)
        )

    # Reproduce the former constant-98% model at the two thresholds that
    # matter for the published comparison, so the cache correction can be read
    # as a number instead of a prose claim.
    flat = flat_hit_model(0.98)
    flat_points = {
        str(threshold): asdict(
            per_request_point(
                threshold,
                start,
                growth,
                price,
                SUMMARY_TOKENS,
                compact_to,
                flat,
            )
        )
        for threshold in (100_000, DEFAULT_THRESHOLD)
    }

    cache_sensitivity = {}
    for scenario, compaction_hit in (
        ("warm", COMPACTION_HIT_WARM),
        ("idle", idle_hit),
        ("cold", COMPACTION_HIT_COLD),
    ):
        cache_sensitivity[scenario] = {
            str(threshold): asdict(
                per_request_point(
                    threshold,
                    start,
                    growth,
                    price,
                    SUMMARY_TOKENS,
                    compact_to,
                    hits,
                    compaction_hit,
                )
            )
            for threshold in (100_000, DEFAULT_THRESHOLD)
        }

    payload = {
        "model": {
            "requests": REQUESTS,
            "requests_to_1m": requests_to_1m,
            "start_prompt": start,
            "growth_per_request": growth,
            "peak_request_share": peak_share,
            "cache_hit_model": "measured by request age and steady prompt size",
            "portfolio_hit_share": portfolio_hit,
            "compaction_hit_share": COMPACTION_HIT_WARM,
            "compaction_hit_share_idle": idle_hit,
            "compaction_target": compact_to,
            "compaction_summary_tokens": SUMMARY_TOKENS,
            "compaction_summary_tokens_sensitivity": SUMMARY_TOKENS_SENSITIVITY,
            "price_blended_usd_per_1m": asdict(price),
            "host_compaction_prompt": measured["observed_compaction_pre_prompt"][
                "median"
            ],
            "default_threshold": DEFAULT_THRESHOLD,
        },
        "curve": [asdict(point) for point in points],
        "selected": asdict(selected),
        "sensitivity": {
            "summary_8k": asdict(
                sensitivity(
                    start, growth, price, SUMMARY_TOKENS_SENSITIVITY, compact_to, hits
                )
            ),
            "growth": growth_sensitivity,
            "compaction_cache": cache_sensitivity,
        },
        "flat_hit_98": flat_points,
        "reference": {
            "no_compaction_total_usd": no_compaction,
            "no_compaction_average_usd": no_compaction / REQUESTS,
            "selected_saving_vs_no_compaction_pct": (
                1 - selected.total_usd / (no_compaction / REQUESTS)
            )
            * 100,
        },
    }
    write_json(DATA, payload)
    draw_cost(points, CHART)

    logger.info(
        "requests_to_1m={} default={}K per_request_usd={:.5f} compaction_share={:.1%} "
        "no_compaction_usd_per_request={:.5f} chart={}",
        requests_to_1m,
        DEFAULT_THRESHOLD // 1000,
        selected.total_usd,
        selected.compaction_share,
        no_compaction / REQUESTS,
        CHART,
    )


if __name__ == "__main__":
    main()
