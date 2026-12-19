"""Trajectory simulation and per-request cost points.

DESIGN BACKGROUND:
  The chart reports average cost per request: conversation plus compaction
  cost divided by the number of normal requests, so one compaction call is
  amortised over the requests it serves and the metric does not depend on
  workload length.

DESIGN RATIONALE:
  A simulated conversation walks a fixed prompt trajectory (start, then a
  constant per-request growth). When the next prompt would exceed the
  threshold, a compaction call pays for the prompt being replaced and the
  summary that seeds the next window; the conversation then continues from the
  measured post-compaction prompt. The request age resets at that point, so
  cache reuse is looked up from the measured tables rather than assumed.

  The horizon is fixed at 981 requests because that is what reaches a 1.0M
  token prompt without compaction. Comparing thresholds over one horizon keeps
  the amortisation denominator equal.

EVIDENCE:
  Start prompt, growth and compaction points come from summary.json; hit
  shares come from measurements.json. Both are measured from real session
  databases, see scripts/cost-analysis/measure.py.

DEPENDENCIES:
  Python standard library only; sibling modules pricing.py and hits.py.
"""

from dataclasses import dataclass

from hits import HitModel, hit_share, steady_hit_share
from pricing import IN_OUT_RATIO, Price, input_cost, request_cost

REQUESTS = 981  # requests needed to reach a 1.0M-token horizon without compaction
THRESHOLD_MIN = 100_000
THRESHOLD_MAX = 900_000
THRESHOLD_STEP = 100_000
DEFAULT_THRESHOLD = 200_000  # product value, fixed in code
# The compaction call follows an idle event in the same session, so the
# provider normally still holds the conversation prefix (measured 0.98 within
# 10 seconds). Idle/cold cache is a sensitivity because a long gap can drop it.
COMPACTION_HIT_WARM = 0.98
COMPACTION_HIT_COLD = 0.0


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
class CostLedger:
    """Whole-horizon cost split by billed token class and compaction calls."""

    hit_input_usd: float
    miss_input_usd: float
    output_usd: float
    compaction_usd: float
    compactions: int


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
    reset: bool = True,
) -> tuple[float, float, int]:
    """Walk the prompt trajectory and split conversation and compaction cost.

    A compaction fires between requests when the next prompt would exceed
    ``threshold``: its input is the full prompt being replaced and its output is
    the summary that seeds the next window (``compact_to`` tokens). The
    compaction call is a real request, but its cost is kept separate so the
    caller can amortise it over the normal requests it serves. After a
    compaction the request age resets, because the provider no longer holds the
    replaced prefix.

    The loop runs exactly ``requests`` iterations (a counted range), so it
    terminates; each iteration advances the request index, and the prompt is
    reset only by a compaction, which is not part of the loop condition.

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
        if reset or origin != "after_compaction":
            share = hit_share(prompt, age, origin, hits)
        else:
            share = steady_hit_share(prompt, origin, hits)
        conversation_cost += request_cost(prompt, price, share)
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


def simulate_ledger(
    requests: int,
    start: float,
    growth: float,
    threshold: int | None,
    compact_to: int,
    price: Price,
    summary_tokens: int,
    hits: HitModel,
    compaction_hit: float = COMPACTION_HIT_WARM,
    reset: bool = True,
) -> CostLedger:
    """Split the same trajectory cost across cache-hit, cache-miss and output.

    The conversation total equals ``simulate_components`` with the same inputs;
    this ledger only exposes the token-class split so the hit/miss price gap
    can be attributed to the post-compaction reset in the published analysis.

    The loop runs exactly ``requests`` iterations; the invariant is that the
    request index equals the number of completed iterations and the variant is
    the remaining iteration count, which strictly decreases to zero.
    """
    prompt = start
    age = 0
    origin = "session_start"
    hit_input = 0.0
    miss_input = 0.0
    output = 0.0
    compaction = 0.0
    compactions = 0
    for _ in range(requests):
        age += 1
        if reset or origin != "after_compaction":
            share = hit_share(prompt, age, origin, hits)
        else:
            share = steady_hit_share(prompt, origin, hits)
        hit_input += prompt * share * price.hit / 1e6
        miss_input += prompt * (1 - share) * price.miss / 1e6
        output += prompt / IN_OUT_RATIO * price.out / 1e6
        prompt += growth
        if threshold is not None and prompt > threshold:
            compaction += (
                input_cost(prompt, price, compaction_hit)
                + summary_tokens * price.out / 1e6
            )
            prompt = compact_to
            age = 0
            origin = "after_compaction"
            compactions += 1
    return CostLedger(
        hit_input_usd=hit_input,
        miss_input_usd=miss_input,
        output_usd=output,
        compaction_usd=compaction,
        compactions=compactions,
    )


def per_request_point(
    threshold: int,
    start: float,
    growth: float,
    price: Price,
    summary_tokens: int,
    compact_to: int,
    hits: HitModel,
    compaction_hit: float = COMPACTION_HIT_WARM,
    reset: bool = True,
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
        reset,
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
