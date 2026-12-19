#!/usr/bin/env python3
"""Cost model for the compaction-threshold trade-off.

DESIGN BACKGROUND:
  The plugin compacts an idle session once its context exceeds a fixed 40,000
  tokens. Choosing that value trades context length per request against how
  often a summarising compaction call is paid for.

DESIGN RATIONALE:
  Two views share one trajectory model. The task view reports the total
  conversation cost of a fixed workload; the per-request view divides
  conversation plus compaction cost by the number of normal requests, so the
  compaction call is amortised over the requests it serves and the metric is
  independent of workload length. The per-request view is the primary
  comparison metric because it normalises away the horizon.

EVIDENCE:
  docs/cost-analysis/summary.json holds the measured aggregates (first prompt,
  per-request growth, peak share, observed compaction points). The model is
  published and explained in docs/cost-analysis.md; this script regenerates
  both charts and per-request.json from that page's assumptions.

DEPENDENCIES:
  matplotlib (Agg backend), loguru, Python standard library only on the
  runtime side.
"""

import json
import math
import os
import re
from dataclasses import asdict, dataclass
from pathlib import Path

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt  # noqa: E402
from matplotlib.ticker import FuncFormatter  # noqa: E402
from loguru import logger  # noqa: E402

ROOT = Path(__file__).resolve().parents[2]
SUMMARY = ROOT / "docs" / "cost-analysis" / "summary.json"
TASK_CHART = ROOT / "docs" / "cost-analysis" / "cost-vs-threshold.png"
PER_REQUEST_CHART = ROOT / "docs" / "cost-analysis" / "cost-per-request-vs-threshold.png"
PER_REQUEST_DATA = ROOT / "docs" / "cost-analysis" / "per-request.json"
LOG_DIR = ROOT / "log"

HIT_SHARE = 0.98
IN_OUT_RATIO = 200
COMPACT_TO_20K = 20_000
REQUESTS = 981  # requests needed to reach a 1.0M-token horizon without compaction
SUMMARY_TOKENS = 2_000  # ~7,716 characters observed for a compaction summary
SUMMARY_TOKENS_SENSITIVITY = 8_000
TASK_THRESHOLD_STEP = 20_000
TASK_THRESHOLD_MIN = 40_000
TASK_THRESHOLD_MAX = 1_000_000
PER_REQUEST_THRESHOLD_MIN = 20_000
PER_REQUEST_THRESHOLD_MAX = 200_000
PER_REQUEST_THRESHOLD_STEP = 1_000
SELECTED_THRESHOLD = 40_000  # product value, fixed in code
# Host native compaction measured at this prompt, so larger thresholds never fire.
HOST_COMPACTION_PROMPT = 169_407

COLOR_CONVERSATION_LINE = "#1f4e79"
COLOR_CONVERSATION_FILL = "#cfe2f3"
COLOR_COMPACTION_FILL = "#f8cbad"
COLOR_SENSITIVITY = "#c00000"
COLOR_SELECTED = "#2e7d32"
COLOR_HOST = "#666666"


@dataclass(frozen=True)
class Price:
    """DeepSeek Flash price set in USD per 1M tokens."""

    hit: float
    miss: float
    out: float


@dataclass(frozen=True)
class CostPoint:
    """Per-request cost decomposition at one compaction threshold."""

    threshold: int
    conversation_usd: float
    compaction_usd: float
    total_usd: float
    compactions: int
    compaction_share: float


@dataclass(frozen=True)
class Minimum:
    """Lowest per-request mean found on the threshold grid."""

    threshold: int
    total_usd: float


PRICE_OFFPEAK = Price(hit=0.003, miss=0.15, out=0.6)
PRICE_PEAK = Price(hit=0.006, miss=0.3, out=1.2)


def blended_price(peak_share: float) -> Price:
    """Blend off-peak and peak prices by the measured peak request share."""
    return Price(
        hit=(1 - peak_share) * PRICE_OFFPEAK.hit + peak_share * PRICE_PEAK.hit,
        miss=(1 - peak_share) * PRICE_OFFPEAK.miss + peak_share * PRICE_PEAK.miss,
        out=(1 - peak_share) * PRICE_OFFPEAK.out + peak_share * PRICE_PEAK.out,
    )


def input_cost(prompt: float, price: Price, hit_share: float = HIT_SHARE) -> float:
    """Input-token cost of one call at the given prompt size.

    Args:
        prompt: input tokens (input + cache read).
        price: USD per 1M tokens.
        hit_share: share of input tokens billed at the cache-hit price.

    Returns:
        USD cost of the input tokens.
    """
    return prompt * (hit_share * price.hit + (1 - hit_share) * price.miss) / 1e6


def request_cost(prompt: float, price: Price, hit_share: float = HIT_SHARE) -> float:
    """Full cost of a normal request: input plus the P/200 assistant reply."""
    return input_cost(prompt, price, hit_share) + prompt / IN_OUT_RATIO * price.out / 1e6


def simulate_components(
    requests: int,
    start: float,
    growth: float,
    threshold: int | None,
    compact_to: int,
    price: Price,
    summary_tokens: int,
) -> tuple[float, float, int]:
    """Walk the prompt trajectory and split conversation and compaction cost.

    A compaction fires between requests when the next prompt would exceed
    ``threshold``: its input is the full prompt being replaced and its output is
    the summary that seeds the next window (``compact_to`` tokens). The
    compaction call is a real request, but its cost is kept separate so the
    caller can amortise it over the normal requests it serves.

    Args:
        requests: number of normal requests in the workload.
        start: first prompt in tokens.
        growth: tokens added to the prompt per request.
        threshold: compaction trigger in tokens, or None to disable it.
        compact_to: prompt level after a compaction.
        price: blended USD price set.
        summary_tokens: compaction summary output tokens.

    Returns:
        Tuple of (conversation cost, compaction cost, compaction count).
    """
    prompt = start
    conversation_cost = 0.0
    compaction_cost = 0.0
    compactions = 0
    for _ in range(requests):
        conversation_cost += request_cost(prompt, price)
        prompt += growth
        if threshold is not None and prompt > threshold:
            # The compaction reply is the summary, not a P/200 assistant reply.
            compaction_cost += input_cost(prompt, price) + summary_tokens * price.out / 1e6
            prompt = compact_to
            compactions += 1
    return conversation_cost, compaction_cost, compactions


def simulate(
    requests: int,
    start: float,
    growth: float,
    threshold: int | None,
    compact_to: int,
    price: Price,
) -> float:
    """Conversation cost only, matching the published task-level chart."""
    conversation_cost, _, _ = simulate_components(
        requests, start, growth, threshold, compact_to, price, SUMMARY_TOKENS
    )
    return conversation_cost


def per_request_point(
    threshold: int,
    start: float,
    growth: float,
    price: Price,
    summary_tokens: int,
) -> CostPoint:
    """Build one per-request cost point, amortising compaction over requests."""
    conversation_cost, compaction_cost, compactions = simulate_components(
        REQUESTS, start, growth, threshold, COMPACT_TO_20K, price, summary_tokens
    )
    total_cost = conversation_cost + compaction_cost
    return CostPoint(
        threshold=threshold,
        conversation_usd=conversation_cost / REQUESTS,
        compaction_usd=compaction_cost / REQUESTS,
        total_usd=total_cost / REQUESTS,
        compactions=compactions,
        compaction_share=compaction_cost / total_cost,
    )


def find_minimum(
    start: float,
    growth: float,
    price: Price,
    summary_tokens: int,
    max_threshold: int = PER_REQUEST_THRESHOLD_MAX,
) -> Minimum:
    """Scan the threshold grid and return the lowest per-request mean.

    The loop strictly decreases ``best.total_usd`` or keeps it unchanged while
    the threshold index advances to a fixed upper bound, so it terminates in
    finitely many iterations.
    """
    best = Minimum(threshold=PER_REQUEST_THRESHOLD_MIN, total_usd=math.inf)
    for threshold in range(PER_REQUEST_THRESHOLD_MIN, max_threshold + 1, PER_REQUEST_THRESHOLD_STEP):
        point = per_request_point(threshold, start, growth, price, summary_tokens)
        if point.total_usd < best.total_usd:
            best = Minimum(threshold=point.threshold, total_usd=point.total_usd)
    return best


def draw_task_cost(
    curves: dict[str, list[tuple[int, float]]],
    baseline: float,
    requests_to_1m: int,
    peak_share: float,
) -> None:
    """Render the conversation-only task cost chart as a white PNG."""
    fig, ax = plt.subplots(figsize=(11.5, 6.5), dpi=200, facecolor="white")
    ax.set_facecolor("white")

    for color, (label, points) in zip(
        (COLOR_CONVERSATION_LINE, COLOR_SENSITIVITY), curves.items(), strict=True
    ):
        ax.plot(
            [threshold / 1000 for threshold, _ in points],
            [cost for _, cost in points],
            color=color,
            linewidth=2,
            marker="o",
            markersize=3.5,
            label=label,
        )

    ax.axhline(baseline, color=COLOR_HOST, linestyle="--", linewidth=2, label="no compaction")
    selected = dict(curves[list(curves)[0]]).get(SELECTED_THRESHOLD)
    if selected is not None:
        ax.axvline(
            SELECTED_THRESHOLD / 1000,
            color=COLOR_SELECTED,
            linestyle=":",
            linewidth=2,
            label=f"selected {SELECTED_THRESHOLD // 1000}K (${selected:.2f})",
        )
    ax.set_title(
        f"DeepSeek Flash task conversation cost vs compaction threshold "
        f"({requests_to_1m} requests, one task)",
        fontsize=15,
        pad=12,
    )
    ax.set_xlabel("Compaction threshold (K tokens)", fontsize=13)
    ax.set_ylabel(
        f"Task conversation cost (USD, 98% cache hit, peak share {peak_share:.0%})",
        fontsize=13,
    )
    ax.tick_params(labelsize=11)
    ax.grid(axis="both", color="#dddddd", linewidth=0.8)
    ax.set_xlim(TASK_THRESHOLD_MIN / 1000 - 10, TASK_THRESHOLD_MAX / 1000 + 20)
    ax.set_ylim(0, baseline * 1.05)
    ax.legend(fontsize=11, frameon=False, loc="lower right")

    fig.tight_layout()
    fig.savefig(TASK_CHART, dpi=200, facecolor="white", transparent=False)
    plt.close(fig)


def draw_per_request_cost(
    points: list[CostPoint],
    sensitivity_points: list[CostPoint],
    minimum: Minimum,
    selected: CostPoint,
) -> None:
    """Render the per-request cost dependency chart as a white PNG."""
    thresholds = [point.threshold / 1000 for point in points]
    conversation = [point.conversation_usd for point in points]
    total = [point.total_usd for point in points]

    fig, ax = plt.subplots(figsize=(11.5, 6.5), dpi=200, facecolor="white")
    ax.set_facecolor("white")

    ax.fill_between(
        thresholds,
        0,
        conversation,
        color=COLOR_CONVERSATION_FILL,
        linewidth=0,
        label="conversation cost",
    )
    ax.fill_between(
        thresholds,
        conversation,
        total,
        color=COLOR_COMPACTION_FILL,
        linewidth=0,
        label="amortized compaction cost",
    )
    ax.plot(
        thresholds,
        total,
        color=COLOR_CONVERSATION_LINE,
        linewidth=2.2,
        marker="o",
        markersize=3,
        markevery=20,
        label="total, summary 2K tokens",
    )
    ax.plot(
        [point.threshold / 1000 for point in sensitivity_points],
        [point.total_usd for point in sensitivity_points],
        color=COLOR_SENSITIVITY,
        linewidth=1.6,
        linestyle="--",
        label="total, summary 8K tokens (sensitivity)",
    )
    ax.axvline(
        SELECTED_THRESHOLD / 1000,
        color=COLOR_SELECTED,
        linestyle=":",
        linewidth=2,
        label=(
            f"selected {SELECTED_THRESHOLD // 1000}K "
            f"(${selected.total_usd:.5f}, {selected.compaction_share:.1%} compaction)"
        ),
    )
    ax.axvline(
        HOST_COMPACTION_PROMPT / 1000,
        color=COLOR_HOST,
        linestyle="--",
        linewidth=1.4,
        label=f"host native compaction {HOST_COMPACTION_PROMPT // 1000}K",
    )
    ax.annotate(
        f"minimum ${minimum.total_usd:.5f}\nat {minimum.threshold // 1000}K",
        xy=(minimum.threshold / 1000, minimum.total_usd),
        xytext=(minimum.threshold / 1000 + 12, minimum.total_usd + 0.00042),
        fontsize=11,
        color="#333333",
        arrowprops={"arrowstyle": "-", "color": "#333333", "linewidth": 1},
    )

    ax.set_title("DeepSeek Flash average cost per request vs compaction threshold", fontsize=15, pad=12)
    ax.set_xlabel("Compaction threshold (K tokens)", fontsize=13)
    ax.set_ylabel("Average cost per request (USD, compaction amortized)", fontsize=13)
    ax.tick_params(labelsize=11)
    ax.yaxis.set_major_formatter(FuncFormatter(lambda value, _: f"${value:.5f}"))
    ax.grid(axis="both", color="#dddddd", linewidth=0.8)
    ax.set_xlim(PER_REQUEST_THRESHOLD_MIN / 1000, PER_REQUEST_THRESHOLD_MAX / 1000)
    ax.set_ylim(0, 0.0024)
    ax.legend(fontsize=10.5, frameon=False, loc="upper center", ncol=2)

    fig.tight_layout()
    fig.savefig(PER_REQUEST_CHART, dpi=200, facecolor="white", transparent=False)
    plt.close(fig)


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
    """Regenerate both charts and the per-request summary from measurements."""
    LOG_DIR.mkdir(exist_ok=True)
    logger.add(
        str(LOG_DIR / "cost-analysis.{time:YYYYMMDDTHH}.log"),
        rotation="1 hour",
        enqueue=True,
    )

    summary = json.loads(SUMMARY.read_text())
    measured = summary["measured"]
    start = measured["prompt_at_first_request"]["median"]
    growth = measured["prompt_growth_per_request"]["median"]
    requests_to_1m = math.ceil((1_000_000 - start) / growth)
    peak_share = measured["peak_request_share"]
    price = blended_price(peak_share)

    thresholds = list(range(TASK_THRESHOLD_MIN, TASK_THRESHOLD_MAX + 1, TASK_THRESHOLD_STEP))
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
    draw_task_cost(curves, baseline, requests_to_1m, peak_share)

    per_request_points = [
        per_request_point(threshold, start, growth, price, SUMMARY_TOKENS)
        for threshold in range(
            PER_REQUEST_THRESHOLD_MIN,
            PER_REQUEST_THRESHOLD_MAX + 1,
            PER_REQUEST_THRESHOLD_STEP,
        )
    ]
    sensitivity_points = [
        per_request_point(threshold, start, growth, price, SUMMARY_TOKENS_SENSITIVITY)
        for threshold in range(
            PER_REQUEST_THRESHOLD_MIN,
            PER_REQUEST_THRESHOLD_MAX + 1,
            PER_REQUEST_THRESHOLD_STEP * 2,
        )
    ]

    minimum = find_minimum(start, growth, price, SUMMARY_TOKENS)
    selected = per_request_point(SELECTED_THRESHOLD, start, growth, price, SUMMARY_TOKENS)
    sensitivity_minimum = find_minimum(start, growth, price, SUMMARY_TOKENS_SENSITIVITY)
    growth_sensitivity = {}
    for label, value in (
        ("p25_growth", measured["prompt_growth_per_request"]["p25"]),
        ("p75_growth", measured["prompt_growth_per_request"]["p75"]),
    ):
        point_min = find_minimum(start, value, price, SUMMARY_TOKENS, max_threshold=400_000)
        growth_sensitivity[label] = {
            "growth": value,
            "minimum_threshold": point_min.threshold,
            "minimum_usd": point_min.total_usd,
            "at_selected_usd": per_request_point(
                SELECTED_THRESHOLD, start, value, price, SUMMARY_TOKENS
            ).total_usd,
        }

    no_compaction = simulate(requests_to_1m, start, growth, None, 0, price)
    payload = {
        "model": {
            "requests": REQUESTS,
            "requests_to_1m": requests_to_1m,
            "start_prompt": start,
            "growth_per_request": growth,
            "peak_request_share": peak_share,
            "cache_hit_share": HIT_SHARE,
            "compaction_target": COMPACT_TO_20K,
            "compaction_summary_tokens": SUMMARY_TOKENS,
            "compaction_summary_tokens_sensitivity": SUMMARY_TOKENS_SENSITIVITY,
            "price_blended_usd_per_1m": asdict(price),
            "host_compaction_prompt": HOST_COMPACTION_PROMPT,
        },
        "curve": [asdict(point) for point in per_request_points],
        "minimum": asdict(minimum),
        "selected": asdict(selected),
        "sensitivity": {
            "summary_8k_minimum": asdict(sensitivity_minimum),
            "growth": growth_sensitivity,
        },
        "reference": {
            "no_compaction_total_usd": no_compaction,
            "no_compaction_average_usd": no_compaction / REQUESTS,
            "selected_saving_vs_no_compaction_pct": (
                1 - selected.total_usd / (no_compaction / REQUESTS)
            )
            * 100,
        },
    }
    write_json(PER_REQUEST_DATA, payload)
    draw_per_request_cost(per_request_points, sensitivity_points, minimum, selected)

    logger.info(
        "requests_to_1m={} selected={}K per_request_usd={:.5f} compaction_share={:.1%} "
        "minimum={}K/{:.5f} no_compaction_usd_per_request={:.5f} chart={}",
        requests_to_1m,
        SELECTED_THRESHOLD // 1000,
        selected.total_usd,
        selected.compaction_share,
        minimum.threshold // 1000,
        minimum.total_usd,
        no_compaction / REQUESTS,
        PER_REQUEST_CHART,
    )


if __name__ == "__main__":
    main()
