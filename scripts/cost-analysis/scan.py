"""Entry logic for the session-database calibration scan.

DESIGN BACKGROUND:
  The cost study needs two numbers it cannot assume: prompt growth per request
  and cache hit share. Both are measured from the account's own OpenCode
  session databases, without prompt text.

DESIGN RATIONALE:
  This module wires the scan together and writes one JSON document that the
  cost model consumes. Reading is in session_db.py, bucket aggregation in
  calibration.py, sample statistics in samples.py; each file stays small and
  the payload shape is visible in one place.

  Growth is reported three ways because they answer different questions: the
  per-segment linear fit says whether the shape is linear, the increment
  distribution gives the expected step, and the aggregate calibration says how
  much a constant step mispredicts total tokens (median growth under-predicts,
  mean growth is close because of tail weight).

EVIDENCE:
  Output: docs/cost-analysis/measurements.json. Only token counters and
  timestamps are read; no session text, id or path is written.

DEPENDENCIES:
  loguru, Python standard library only; sibling modules session_db.py,
  calibration.py and samples.py.
"""

import datetime as dt
import glob
import statistics
from collections import defaultdict
from pathlib import Path

from loguru import logger

from calibration import (
    aggregate_calibration,
    hit_by_age,
    hit_by_gap,
    hit_by_prompt,
    hit_steady_by_prompt,
    write_json,
)
from recovery import build_post_compaction
from samples import linear_fit, stats
from session_db import labelled_segments, read_steps, segment_requests

ROOT = Path(__file__).resolve().parents[2]
DBS = sorted(
    glob.glob(
        str(
            Path.home()
            / ".local/share/opencode-workspaces/*/sessions/*/opencode/opencode.db"
        )
    )
)
OUT = ROOT / "docs" / "cost-analysis" / "measurements.json"
LOG_DIR = ROOT / "log"


def build_payload(sessions: list[dict]) -> dict:
    """Aggregate read steps into the calibration document.

    ALGORITHM:
        Split every session at its compaction events into segments, then report
        three families of numbers:
        1. Growth: the distribution of consecutive-prompt increments, the
           per-segment linear fit (R² and slope) and a decile profile that shows
           whether the step shrinks as a segment ages. A constant-growth
           prediction is replayed against the measured prompt totals, so the
           error of the model input is a number rather than a claim.
        2. Cache: token-weighted hit shares by request age inside a segment,
           by prompt size once warm, by idle gap before the request, for the
           portfolio as a whole, and the post-compaction recovery profile and
           decay fit built by recovery.py.
        3. Source: how many databases, sessions, segments and requests the
           numbers rest on, which bounds every conclusion drawn from them.

    RATIONALE:
        The document is one JSON tree because the cost model consumes all of
        it together; splitting it would let the model read a stale table.

    EDGE CASES:
        A segment always has at least two requests (labelled_segments filters),
        so a decile position always indexes a non-empty delta list. The daily mean
        needs at least two days to carry a standard deviation; fewer days means
        the scan is looking at far too little data, so it should fail rather
        than report a narrow table.
    """
    labelled = labelled_segments(sessions)
    segments = [row["segment"] for row in labelled]
    origins = [row["origin"] for row in labelled]
    requests = []
    for segment in segments:
        previous = None
        for step in segment:
            requests.append(
                {
                    **step,
                    "gap": (step["time"] - previous["time"]) / 1000
                    if previous
                    else None,
                }
            )
            previous = step

    increments = []
    positive = []
    for segment in segments:
        prompts = [step["prompt"] for step in segment]
        for before, after in zip(prompts, prompts[1:]):
            delta = after - before
            increments.append(delta)
            if delta > 0:
                positive.append(delta)

    fits = [linear_fit(segment) for segment in segments if len(segment) >= 5]
    r2 = [round(value * 100) for value, _ in fits]
    slopes = [round(slope) for _, slope in fits]

    position_buckets: list[list[int]] = [[] for _ in range(10)]
    for segment in segments:
        prompts = [step["prompt"] for step in segment]
        deltas = [after - before for before, after in zip(prompts, prompts[1:])]
        for index, delta in enumerate(deltas):
            position_buckets[int(index * 10 / len(deltas))].append(delta)

    daily: dict[dt.date, list[int]] = defaultdict(list)
    for segment in segments:
        prompts = [step["prompt"] for step in segment]
        for step, delta in zip(
            segment[1:], (b - a for a, b in zip(prompts, prompts[1:]))
        ):
            daily[
                dt.datetime.fromtimestamp(step["time"] / 1000, dt.timezone.utc).date()
            ].append(delta)
    # Reporting floor, not a data filter: the daily figure is used only as a
    # stability statement about the growth step, and a mean over a handful of
    # increments measures the day's request scheduling rather than growth.
    # Days below the floor are left out of that one metric only; all increments
    # still enter the growth distribution above.
    daily_means = [
        statistics.fmean(values) for values in daily.values() if len(values) >= 20
    ]

    prompt_total = sum(row["prompt"] for row in requests)
    return {
        "source": {
            "session_databases_scanned": len(DBS),
            "sessions_with_requests": sum(
                1 for s in sessions if segment_requests(s["steps"])
            ),
            "segments": len(segments),
            "requests": len(requests),
            "portfolio_mean_prompt_tokens": round(prompt_total / len(requests)),
        },
        "growth": {
            "increments_all": stats(increments, 0),
            "increments_positive": stats(positive, 0),
            "negative_increment_count": sum(1 for value in increments if value < 0),
            "linear_fit": {
                "segments_fitted": len(fits),
                "r2_pct": stats(r2, 1),
                "slope_tokens_per_request": stats(slopes, 1),
            },
            "increment_by_position_decile": [
                round(statistics.fmean(values), 1) if values else None
                for values in position_buckets
            ],
            "daily_mean_increment": {
                "days": len(daily_means),
                "mean": round(statistics.fmean(daily_means), 1),
                "sd": round(statistics.stdev(daily_means), 1),
                "cv": round(
                    statistics.stdev(daily_means) / statistics.fmean(daily_means), 3
                ),
                "min": round(min(daily_means), 1),
                "max": round(max(daily_means), 1),
            },
            "aggregate_calibration": {
                "median_growth": aggregate_calibration(
                    segments, statistics.median(increments)
                ),
                "mean_growth": aggregate_calibration(
                    segments, statistics.fmean(increments)
                ),
            },
        },
        "cache": {
            "portfolio_hit_share": round(
                sum(row["cached"] for row in requests) / prompt_total, 4
            ),
            "request_hit_share": stats(
                [row["cached"] / row["prompt"] for row in requests], 4
            ),
            "by_age": {
                "session_start": hit_by_age(segments, origins, "session_start"),
                "after_compaction": hit_by_age(segments, origins, "after_compaction"),
            },
            "steady_by_prompt": {
                "session_start": hit_steady_by_prompt(
                    segments, origins, "session_start"
                ),
                "after_compaction": hit_steady_by_prompt(
                    segments, origins, "after_compaction"
                ),
            },
            "by_prompt": hit_by_prompt(requests),
            "by_gap": hit_by_gap(requests),
            "tokens": {
                "prompt": prompt_total,
                "uncached_input": sum(row["input"] for row in requests),
                "cache_read": sum(row["cached"] for row in requests),
                "output": sum(row["output"] for row in requests),
            },
            "post_compaction": build_post_compaction(sessions, labelled),
        },
    }


@logger.catch(reraise=True)
def run() -> None:
    """Scan session databases and write the calibration file."""
    LOG_DIR.mkdir(exist_ok=True)
    logger.add(
        str(LOG_DIR / "cost-measure.{time:YYYYMMDDTHH}.log"),
        rotation="1 hour",
    )

    sessions = []
    for path in DBS:
        sessions.extend(read_steps(path))
    payload = build_payload(sessions)
    write_json(OUT, payload)
    logger.info("wrote {}", OUT)
