#!/usr/bin/env python3
"""Regenerate the cost-vs-threshold chart from the published measurements.

Reads docs/cost-analysis/summary.json (aggregate numbers only, no session
content) and re-applies the documented model, so the page and the chart stay
in sync.

Prices: DeepSeek Flash, USD per 1M tokens, official pricing page.
Model: prompt_i = input + cache read; output_i = prompt_i / 200; 98% of input
tokens are cache hits; the peak/off-peak mix is the measured request share.
"""

import json
import math
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SUMMARY = ROOT / "docs" / "cost-analysis" / "summary.json"
CHART = ROOT / "docs" / "cost-analysis" / "cost-vs-threshold.png"

PRICE_OFFPEAK = {"hit": 0.003, "miss": 0.15, "out": 0.6}
PRICE_PEAK = {"hit": 0.006, "miss": 0.3, "out": 1.2}
HIT_SHARE = 0.98
IN_OUT_RATIO = 200
COMPACT_TO_20K = 20_000
THRESHOLD_STEP = 20_000
THRESHOLD_MIN = 40_000
THRESHOLD_MAX = 1_000_000
SELECTED_THRESHOLD = THRESHOLD_MIN  # the product threshold is the grid floor
COLORS = ("#1f4e79", "#c00000")


def blended_price(peak_share: float) -> dict[str, float]:
    return {
        key: (1 - peak_share) * PRICE_OFFPEAK[key] + peak_share * PRICE_PEAK[key]
        for key in PRICE_OFFPEAK
    }


def request_cost(prompt: float, price: dict[str, float]) -> float:
    return (
        prompt * (HIT_SHARE * price["hit"] + (1 - HIT_SHARE) * price["miss"]) / 1e6
        + prompt / IN_OUT_RATIO * price["out"] / 1e6
    )


def simulate(
    requests: int,
    start: float,
    growth: float,
    threshold: int | None,
    compact_to: int,
    price: dict[str, float],
) -> float:
    prompt = start
    total = 0.0
    for _ in range(requests):
        total += request_cost(prompt, price)
        prompt += growth
        if threshold is not None and prompt > threshold:
            prompt = compact_to
    return total


def draw(curves: dict[str, list[tuple[int, float]]], baseline: float, numbers: dict) -> None:
    fig, ax = plt.subplots(figsize=(11.5, 6.5), dpi=200, facecolor="white")
    ax.set_facecolor("white")

    for color, (label, points) in zip(COLORS, curves.items()):
        ax.plot(
            [t / 1000 for t, _ in points],
            [cost for _, cost in points],
            color=color,
            linewidth=2,
            marker="o",
            markersize=3.5,
            label=label,
        )

    ax.axhline(baseline, color="#666666", linestyle="--", linewidth=2, label="no compaction")
    selected = dict(curves[list(curves)[0]]).get(SELECTED_THRESHOLD)
    if selected is not None:
        ax.axvline(
            SELECTED_THRESHOLD / 1000,
            color="#2e7d32",
            linestyle=":",
            linewidth=2,
            label=f"selected {SELECTED_THRESHOLD // 1000}K (${selected:.2f})",
        )
    ax.set_title(
        f"DeepSeek Flash task cost vs compaction threshold "
        f"({numbers['requests_to_1m']} requests, one task)",
        fontsize=15,
        pad=12,
    )
    ax.set_xlabel("Compaction threshold (K tokens)", fontsize=13)
    ax.set_ylabel(
        f"Task cost (USD, 98% cache hit, peak share {numbers['peak_request_share']:.0%})",
        fontsize=13,
    )
    ax.tick_params(labelsize=11)
    ax.grid(axis="both", color="#dddddd", linewidth=0.8)
    ax.set_xlim(THRESHOLD_MIN / 1000 - 10, THRESHOLD_MAX / 1000 + 20)
    ax.set_ylim(0, baseline * 1.05)
    ax.legend(fontsize=11, frameon=False, loc="lower right")

    fig.tight_layout()
    fig.savefig(CHART, dpi=200, facecolor="white", transparent=False)
    plt.close(fig)


def main() -> None:
    summary = json.loads(SUMMARY.read_text())
    measured = summary["measured"]
    start = measured["prompt_at_first_request"]["median"]
    growth = measured["prompt_growth_per_request"]["median"]
    requests_to_1m = math.ceil((1_000_000 - start) / growth)
    peak_share = measured["peak_request_share"]
    price = blended_price(peak_share)

    thresholds = list(range(THRESHOLD_MIN, THRESHOLD_MAX + 1, THRESHOLD_STEP))
    curves = {}
    for label, compact_to in (
        ("compaction target 20K", COMPACT_TO_20K),
        (
            f"compaction target {round(measured['observed_compaction_post_prompt']['median'] / 1000)}K"
            " (measured)",
            round(measured["observed_compaction_post_prompt"]["median"]),
        ),
    ):
        curves[label] = [
            (threshold, simulate(requests_to_1m, start, growth, threshold, compact_to, price))
            for threshold in thresholds
            if threshold > compact_to
        ]
    baseline = simulate(requests_to_1m, start, growth, None, 0, price)

    numbers = {"requests_to_1m": requests_to_1m, "peak_request_share": peak_share}
    draw(curves, baseline, numbers)
    selected = simulate(requests_to_1m, start, growth, SELECTED_THRESHOLD, COMPACT_TO_20K, price)
    print(
        f"requests_to_1m={requests_to_1m} baseline_usd={baseline:.4f} "
        f"selected={SELECTED_THRESHOLD // 1000}K selected_usd={selected:.4f} chart={CHART}"
    )


if __name__ == "__main__":
    main()
