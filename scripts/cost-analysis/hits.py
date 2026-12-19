"""Measured cache hit share lookup.

DESIGN BACKGROUND:
  A prompt is billed at two prices: tokens the provider already cached cost
  about 1/50 of fresh tokens. The hit share therefore dominates input cost,
  and it is not constant: a new segment re-reads its prompt, later requests
  reuse the prefix.

DESIGN RATIONALE:
  `measurements.json` records hit share two ways: by request age inside a
  segment (1..10, then a steady bucket) and, once warm, by prompt size. This
  module turns those tables into a lookup so the trajectory simulation can ask
  for the share of any request. Origin matters because the first request of a
  session differs from the first request after a compaction.

EVIDENCE:
  docs/cost-analysis/measurements.json, produced by measure.py from the
  account's own session databases (13,055 requests, 235 segments).

DEPENDENCIES:
  Python standard library only.
"""

import math
from dataclasses import dataclass

MAX_AGE = 10  # measured age buckets above this share one steady-state table


@dataclass(frozen=True)
class HitModel:
    """Measured cache hit shares.

    ``age`` maps a segment origin to request ages 1..10. ``steady`` maps the
    same origins to (low, high, share) prompt buckets used above age 10.
    """

    age: dict[str, list[float]]
    steady: dict[str, list[tuple[float, float, float]]]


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
    steady: dict[str, list[tuple[float, float, float]]] = {}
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
    if age < 1:
        raise ValueError(f"request age starts at 1, got {age}")
    table = model.age[origin]
    if age <= MAX_AGE:
        return table[age]
    return steady_hit_share(prompt, origin, model)


def steady_hit_share(prompt: float, origin: str, model: HitModel) -> float:
    """Return the warmed steady-state share for a prompt size, ignoring age.

    Used for the reset-free counterfactual: a post-compaction request keeps the
    steady share its prompt size would have if the prefix were not replaced.
    """
    for low, high, share in model.steady[origin]:
        if low <= prompt < high:
            return share
    raise ValueError(
        f"no measured hit bucket covers prompt {prompt} for origin {origin}"
    )
