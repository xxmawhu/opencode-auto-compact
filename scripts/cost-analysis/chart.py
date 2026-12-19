"""Single-line chart of average cost per request against the threshold.

DESIGN BACKGROUND:
  The reader has to pick one compaction threshold. The figure shows the full
  price of that choice across the grid, not a single recommended value.

DESIGN RATIONALE:
  The decision is one threshold, so the figure is one line over the fixed
  100k..900k grid rather than a family of scenario series. The product value is
  one point on that line, so it is annotated instead of drawn as a second
  series. White background, PNG output and English labels match the public
  README rendering.

  The PNG is written to a sibling temporary file and moved into place, so a
  reader or a watcher never sees a half-written image.

EVIDENCE:
  The y values are produced by trajectory.per_request_point from measured
  inputs; the chart itself carries no independent assumption.

DEPENDENCIES:
  matplotlib with the Agg backend; sibling module trajectory.py.
"""

import os
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.ticker import FuncFormatter  # noqa: E402

from trajectory import (  # noqa: E402
    CostPoint,
    DEFAULT_THRESHOLD,
    THRESHOLD_MAX,
    THRESHOLD_MIN,
)

COLOR_LINE = "#1f4e79"


def draw_cost(points: list[CostPoint], chart: Path) -> None:
    """Render the single-line per-request cost dependency chart."""
    thresholds = [point.threshold / 1000 for point in points]
    totals = [point.total_usd for point in points]
    default_point = next(
        point for point in points if point.threshold == DEFAULT_THRESHOLD
    )

    fig, ax = plt.subplots(figsize=(11.5, 6.5), dpi=200, facecolor="white")
    ax.set_facecolor("white")

    ax.plot(
        thresholds,
        totals,
        color=COLOR_LINE,
        linewidth=2.2,
        marker="o",
        markersize=6,
    )
    ax.plot(
        [DEFAULT_THRESHOLD / 1000],
        [default_point.total_usd],
        color=COLOR_LINE,
        marker="o",
        markersize=10,
    )
    ax.annotate(
        f"product threshold {DEFAULT_THRESHOLD // 1000}K\n"
        f"${default_point.total_usd:.4f} per request",
        xy=(DEFAULT_THRESHOLD / 1000, default_point.total_usd),
        xytext=(18, -34),
        textcoords="offset points",
        fontsize=11,
        color=COLOR_LINE,
    )

    ax.set_title(
        "DeepSeek Flash average cost per request vs compaction threshold",
        fontsize=15,
        pad=12,
    )
    ax.set_xlabel("Compaction threshold (K tokens)", fontsize=13)
    ax.set_ylabel("Average cost per request (USD, compaction amortized)", fontsize=13)
    ax.tick_params(labelsize=11)
    ax.set_xticks(thresholds)
    ax.yaxis.set_major_formatter(FuncFormatter(lambda value, _: f"${value:.4f}"))
    ax.grid(axis="both", color="#dddddd", linewidth=0.8)
    ax.set_xlim(THRESHOLD_MIN / 1000 - 20, THRESHOLD_MAX / 1000 + 20)
    ax.set_ylim(0, max(totals) * 1.15)

    fig.tight_layout()
    tmp = chart.with_name(chart.name + ".tmp")
    fig.savefig(tmp, format="png", dpi=200, facecolor="white", transparent=False)
    plt.close(fig)
    os.replace(tmp, chart)
