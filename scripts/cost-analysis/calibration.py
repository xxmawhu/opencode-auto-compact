"""Aggregate the measured growth and cache-reuse tables.

DESIGN BACKGROUND:
  The cost study consumes hit shares as a lookup: which share applies to a
  request depends on where the request sits inside a segment and how large the
  prompt has grown. One aggregate number would hide the post-reset penalty that
  dominates a frequently compacted run.

DESIGN RATIONALE:
  Buckets are the levels a real trajectory crosses, so every bucket has a
  reporting purpose: prompt buckets follow the trajectory from the first
  request to above the host's compaction point, age buckets separate the
  post-reset warm-up from steady traffic, and gap buckets separate a warm
  cache from a cache that expired during an idle gap.

  Hit shares are token-weighted (cache reads divided by prompt tokens), not
  averages of per-request ratios, because the billed cost is proportional to
  tokens.

EVIDENCE:
  Inputs are the request records read by session_db.py; outputs are the
  ``cache`` tables of docs/cost-analysis/measurements.json.

DEPENDENCIES:
  Python standard library only; sibling modules samples.py and jsonio.py.
"""

import math
import os
from collections import defaultdict
from pathlib import Path

from jsonio import dumps
from samples import stats

# Prompt buckets are the levels a real trajectory crosses: a first request
# near 27k, steady requests in the tens of thousands, and a few sessions above
# the host's native compaction point.
PROMPT_BUCKETS = [
    (0, 30_000),
    (30_000, 50_000),
    (50_000, 75_000),
    (75_000, 100_000),
    (100_000, 150_000),
    (150_000, 200_000),
    (200_000, math.inf),
]

# Request age inside a segment. The table is the calibration input for the
# per-request cost model: it is measured, not fitted, so no experiment is
# needed to reproduce it.
AGE_BUCKETS = [(1, 1), (2, 2), (3, 5), (6, 10), (11, math.inf)]

GAP_BUCKETS = [(0, 10), (10, 60), (60, 300), (300, 1_800), (1_800, math.inf)]


def bucket_label(low: float, high: float) -> str:
    """Render a bucket as ``low-high`` or ``low+`` for the open-ended last one."""
    return f"{low}-{high}" if math.isfinite(high) else f"{low}+"


def aggregate_calibration(segments: list[list[dict]], growth: float) -> dict:
    """Compare a constant-growth prediction with the measured prompt totals.

    The prediction keeps each segment's measured first prompt and adds
    ``growth`` per request, so only the growth coefficient can cause error.
    """
    errors = []
    observed_total = 0.0
    predicted_total = 0.0
    for segment in segments:
        observed = sum(step["prompt"] for step in segment)
        predicted = sum(segment[0]["prompt"] + growth * i for i in range(len(segment)))
        observed_total += observed
        predicted_total += predicted
        errors.append(abs(predicted - observed) / observed)
    return {
        "growth": growth,
        "predicted_over_observed_pct": round(
            (predicted_total / observed_total - 1) * 100, 2
        ),
        "segment_ape_pct": stats([100 * error for error in errors], 1),
    }


def hit_by_age(
    segments: list[list[dict]], origins: list[str], origin: str
) -> list[dict]:
    """Cache hit share by request age inside segments from one origin."""
    buckets: dict[str, list[dict]] = defaultdict(list)
    for segment, segment_origin in zip(segments, origins):
        if segment_origin != origin:
            continue
        for age, step in enumerate(segment, start=1):
            label = next(
                (
                    bucket_label(low, high)
                    for low, high in AGE_BUCKETS
                    if low <= age <= high
                ),
                None,
            )
            if label:
                buckets[label].append(step)
    out = []
    for low, high in AGE_BUCKETS:
        label = bucket_label(low, high)
        rows = buckets[label]
        if not rows:
            continue
        out.append(
            {
                "age": label,
                "n": len(rows),
                "prompt_tokens": sum(row["prompt"] for row in rows),
                "cache_read_tokens": sum(row["cached"] for row in rows),
                "hit_share": round(
                    sum(row["cached"] for row in rows)
                    / sum(row["prompt"] for row in rows),
                    4,
                ),
            }
        )
    return out


def hit_steady_by_prompt(
    segments: list[list[dict]], origins: list[str], origin: str
) -> list[dict]:
    """Cache hit share by prompt size once a segment has warmed up (age >= 11).

    Early requests are excluded so a compaction reset cannot lower the
    steady-state hit share of a large prompt.
    """
    out = []
    rows = [
        step
        for segment, segment_origin in zip(segments, origins)
        if segment_origin == origin
        for step in segment[10:]
    ]
    for low, high in PROMPT_BUCKETS:
        bucket = [row for row in rows if low <= row["prompt"] < high]
        if not bucket:
            continue
        out.append(
            {
                "prompt": bucket_label(low, high),
                "n": len(bucket),
                "hit_share": round(
                    sum(row["cached"] for row in bucket)
                    / sum(row["prompt"] for row in bucket),
                    4,
                ),
            }
        )
    return out


def hit_by_prompt(requests: list[dict]) -> list[dict]:
    """Cache hit share by prompt size."""
    out = []
    for low, high in PROMPT_BUCKETS:
        rows = [row for row in requests if low <= row["prompt"] < high]
        if not rows:
            continue
        out.append(
            {
                "prompt": bucket_label(low, high),
                "n": len(rows),
                "hit_share": round(
                    sum(row["cached"] for row in rows)
                    / sum(row["prompt"] for row in rows),
                    4,
                ),
            }
        )
    return out


def hit_by_gap(requests: list[dict]) -> list[dict]:
    """Cache hit share by idle gap before a request."""
    out = []
    for low, high in GAP_BUCKETS:
        rows = [
            row
            for row in requests
            if row["gap"] is not None and low <= row["gap"] < high
        ]
        if not rows:
            continue
        out.append(
            {
                "gap_seconds": bucket_label(low, high),
                "n": len(rows),
                "hit_share": round(
                    sum(row["cached"] for row in rows)
                    / sum(row["prompt"] for row in rows),
                    4,
                ),
            }
        )
    return out


def write_json(path: Path, payload: dict) -> None:
    """Atomically replace ``path`` with the Prettier-layout JSON of ``payload``.

    The temporary file sits next to the target so ``os.replace`` stays atomic
    on the same filesystem; the layout comes from jsonio.py so a regenerated
    artefact diffs cleanly against the committed one.
    """
    tmp = path.with_suffix(path.suffix + ".tmp")
    tmp.write_text(dumps(payload))
    os.replace(tmp, path)
