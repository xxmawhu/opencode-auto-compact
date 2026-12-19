#!/usr/bin/env python3
"""Cost model for the compaction-threshold trade-off.

DESIGN BACKGROUND:
  The plugin compacts an idle session once its context exceeds a fixed
  200,000 tokens. Choosing that value trades context length per request against
  how often a summarising compaction call is paid for.

DESIGN RATIONALE:
  The chart reports average cost per request: conversation plus compaction
  cost divided by the number of normal requests, so the compaction call is
  amortised over the requests it serves and the metric is independent of
  workload length. One line is drawn over the fixed evaluation grid
  (100k..900k in 100k steps) because the decision is a single threshold, not a
  family of scenarios.

  Cache hit share is not a constant. A request pays the miss price for tokens
  the provider has not cached yet; the first request after a session start or
  a compaction re-reads the prompt, and later requests reuse the prefix. The
  model therefore takes the measured hit share by request age and, once a
  window has warmed up, by prompt size. Compaction itself runs right after an
  idle event, so its input is normally cached; lower hit shares are reported
  as a sensitivity, not as the baseline.

EVIDENCE:
  docs/cost-analysis/summary.json holds the measured aggregates (first prompt,
  growth, peak share, observed compaction points).
  docs/cost-analysis/measurements.json holds the measured cache hit shares by
  request age and prompt size. Both are regenerated from real session
  databases; scripts/cost-analysis/measure.py produces the second file.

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
MEASUREMENTS = ROOT / "docs" / "cost-analysis" / "measurements.json"
CHART = ROOT / "docs" / "cost-analysis" / "cost-per-request-vs-threshold.png"
DATA = ROOT / "docs" / "cost-analysis" / "per-request.json"
LOG_DIR = ROOT / "log"

IN_OUT_RATIO = 200
REQUESTS = 981  # requests needed to reach a 1.0M-token horizon without compaction
SUMMARY_TOKENS = 2_000  # ~7,716 characters observed for a compaction summary
SUMMARY_TOKENS_SENSITIVITY = 8_000
THRESHOLD_MIN = 100_000
THRESHOLD_MAX = 900_000
THRESHOLD_STEP = 100_000
DEFAULT_THRESHOLD = 200_000  # product value, fixed in code
# The compaction call follows an idle event in the same session, so the
# provider normally still holds the conversation prefix (measured 0.98 within
# 10 seconds). Idle/cold cache is a sensitivity because a long gap can drop it.
COMPACTION_HIT_WARM = 0.98
COMPACTION_HIT_COLD = 0.0

COLOR_LINE = "#1f4e79"
MAX_AGE = 10  # measured age buckets above this share one steady-state table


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
    compaction_usd_per_event: float


@dataclass(frozen=True)
class Sensitivity:
    """Per-request cost at one threshold under one changed input."""

    threshold: int
    total_usd: float
    growth: float | None = None
    compaction_hit: float | None = None


@dataclass(frozen=True)
class HitModel:
    """Measured cache hit shares.

    ``age`` maps a segment origin to request ages 1..10. ``steady`` maps the
    same origins to (low, high, share) prompt buckets used above age 10.
    """

    age: dict[str, list[float]]
    steady: dict[str, list[tuple[int, int, float]]]


PRICE_OFFPEAK = Price(hit=0.003, miss=0.15, out=0.6)
PRICE_PEAK = Price(hit=0.006, miss=0.3, out=1.2)


def blended_price(peak_share: float) -> Price:
    """Blend off-peak and peak prices by the measured peak request share."""
    return Price(
        hit=(1 - peak_share) * PRICE_OFFPEAK.hit + peak_share * PRICE_PEAK.hit,
        miss=(1 - peak_share) * PRICE_OFFPEAK.miss + peak_share * PRICE_PEAK.miss,
        out=(1 - peak_share) * PRICE_OFFPEAK.out + peak_share * PRICE_PEAK.out,
    )


def input_cost(prompt: float, price: Price, hit_share: float) -> float:
    """Input-token cost of one call at the given prompt size and hit share."""
    return prompt * (hit_share * price.hit + (1 - hit_share) * price.miss) / 1e6


def request_cost(prompt: float, price: Price, hit_share: float) -> float:
    """Full cost of a normal request: input plus the P/200 assistant reply."""
    return (
        input_cost(prompt, price, hit_share) + prompt / IN_OUT_RATIO * price.out / 1e6
    )


def parse_bucket(label: str) -> tuple[float, float]:
    """Turn a measured bucket label such as ``30000-50000`` or ``11+`` into bounds."""
    if label.endswith("+"):
        return float(label[:-1]), math.inf
    low, _, high = label.partition("-")
    return float(low), float(high) if high else math.inf


def load_hit_model(measurements: dict) -> HitModel:
    """Build the hit model from the measured age and steady-state tables."""
    cache = measurements["cache"]
    age: dict[str, list[float]] = {}
    for origin, rows in cache["by_age"].items():
        values = [0.0] * (MAX_AGE + 1)
        for row in rows:
            low, high = parse_bucket(row["age"])
            upper = MAX_AGE if math.isinf(high) else min(int(high), MAX_AGE)
            for request_age in range(int(low), upper + 1):
                values[request_age] = row["hit_share"]
        age[origin] = values
    steady: dict[str, list[tuple[int, int, float]]] = {}
    for origin, rows in cache["steady_by_prompt"].items():
        steady[origin] = [
            (*parse_bucket(row["prompt"]), row["hit_share"]) for row in rows
        ]
    return HitModel(age=age, steady=steady)


def flat_hit_model(share: float) -> HitModel:
    """Hit model with one constant share, used to quantify the old assumption."""
    return HitModel(
        age={
            origin: [share] * (MAX_AGE + 1)
            for origin in ("session_start", "after_compaction")
        },
        steady={
            origin: [(0, math.inf, share)]
            for origin in ("session_start", "after_compaction")
        },
    )


def hit_share(prompt: float, age: int, origin: str, model: HitModel) -> float:
    """Return the measured cache hit share for one request.

    Args:
        prompt: input plus cache-read tokens.
        age: 1-based request age inside the current segment.
        origin: ``session_start`` or ``after_compaction``.
        model: measured hit tables.

    Returns:
        Share of the prompt billed at the cache-hit price.
    """
    table = model.age[origin]
    if age <= MAX_AGE:
        return table[age]
    for low, high, share in model.steady[origin]:
        if low <= prompt < high:
            return share
    return model.steady[origin][-1][2]


def simulate_components(
    requests: int,
    start: float,
    growth: float,
    threshold: int | None,
    compact_to: int,
    price: Price,
    summary_tokens: int,
    hits: HitModel,
    compaction_hit: float = COMPACTION_HIT_WARM,
) -> tuple[float, float, int]:
    """Walk the prompt trajectory and split conversation and compaction cost.

    A compaction fires between requests when the next prompt would exceed
    ``threshold``: its input is the full prompt being replaced and its output is
    the summary that seeds the next window (``compact_to`` tokens). The
    compaction call is a real request, but its cost is kept separate so the
    caller can amortise it over the normal requests it serves. After a
    compaction the request age resets, because the provider no longer holds the
    replaced prefix.

    Returns:
        Tuple of (conversation cost, compaction cost, compaction count).
    """
    prompt = start
    age = 0
    origin = "session_start"
    conversation_cost = 0.0
    compaction_cost = 0.0
    compactions = 0
    for _ in range(requests):
        age += 1
        conversation_cost += request_cost(
            prompt, price, hit_share(prompt, age, origin, hits)
        )
        prompt += growth
        if threshold is not None and prompt > threshold:
            compaction_cost += (
                input_cost(prompt, price, compaction_hit)
                + summary_tokens * price.out / 1e6
            )
            prompt = compact_to
            age = 0
            origin = "after_compaction"
            compactions += 1
    return conversation_cost, compaction_cost, compactions


def per_request_point(
    threshold: int,
    start: float,
    growth: float,
    price: Price,
    summary_tokens: int,
    compact_to: int,
    hits: HitModel,
    compaction_hit: float = COMPACTION_HIT_WARM,
) -> CostPoint:
    """Build one per-request cost point, amortising compaction over requests."""
    conversation_cost, compaction_cost, compactions = simulate_components(
        REQUESTS,
        start,
        growth,
        threshold,
        compact_to,
        price,
        summary_tokens,
        hits,
        compaction_hit,
    )
    total_cost = conversation_cost + compaction_cost
    return CostPoint(
        threshold=threshold,
        conversation_usd=conversation_cost / REQUESTS,
        compaction_usd=compaction_cost / REQUESTS,
        total_usd=total_cost / REQUESTS,
        compactions=compactions,
        compaction_share=compaction_cost / total_cost,
        compaction_usd_per_event=(
            compaction_cost / compactions if compactions else 0.0
        ),
    )


def threshold_grid() -> range:
    """Return the fixed evaluation grid: 100k..900k in 100k steps."""
    return range(THRESHOLD_MIN, THRESHOLD_MAX + 1, THRESHOLD_STEP)


def draw_cost(points: list[CostPoint]) -> None:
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
    # The product threshold is one point on the same line, so it is annotated
    # instead of drawn as a second series.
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
    fig.savefig(CHART, dpi=200, facecolor="white", transparent=False)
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


def sensitivity(
    start: float,
    growth: float,
    price: Price,
    summary_tokens: int,
    compact_to: int,
    hits: HitModel,
    compaction_hit: float = COMPACTION_HIT_WARM,
) -> Sensitivity:
    """Per-request cost at the default threshold for one assumption set."""
    point = per_request_point(
        DEFAULT_THRESHOLD,
        start,
        growth,
        price,
        summary_tokens,
        compact_to,
        hits,
        compaction_hit,
    )
    return Sensitivity(
        threshold=DEFAULT_THRESHOLD,
        total_usd=point.total_usd,
        growth=growth,
        compaction_hit=compaction_hit,
    )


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
    draw_cost(points)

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
