#!/usr/bin/env python3
"""Measure context growth and cache reuse from real OpenCode session databases.

DESIGN BACKGROUND:
  The public cost study walks a synthetic prompt trajectory whose growth per
  request and cache hit share are single constants. Both constants decide the
  result, so they must be measured rather than assumed: growth sets how fast a
  conversation reaches a compaction threshold, and the hit share sets the
  input price because a cache miss costs about 50x a hit.

DESIGN RATIONALE:
  A session is split into segments at every compaction. Each segment is a
  fresh prompt trajectory, so growth and cache reuse can be measured without
  mixing a reset into a slope. Cache hit share is reported by request age
  inside a segment, because the first request after a reset re-reads the
  prompt and only later requests reuse the prefix.

EVIDENCE:
  Reads only token counters and timestamps from the account's own session
  databases (input, cache read, output). No prompt text, session id or path is
  written. Aggregates land in docs/cost-analysis/measurements.json, which
  scripts/cost-analysis/model.py consumes.

DEPENDENCIES:
  Python standard library only.
"""

import datetime as dt
import glob
import json
import math
import sqlite3
import statistics
from collections import defaultdict
from pathlib import Path

HOME = Path.home()
DBS = sorted(
    glob.glob(
        str(HOME / ".local/share/opencode-workspaces/*/sessions/*/opencode/opencode.db")
    )
)
OUT = (
    Path(__file__).resolve().parents[2] / "docs" / "cost-analysis" / "measurements.json"
)

# The session databases keep growing while this study runs. A fixed snapshot
# cutoff keeps the committed calibration reproducible; advance it to refresh
# the study from newer sessions.
CUTOFF = dt.datetime(2026, 12, 19, 12, 6, tzinfo=dt.timezone.utc)
CUTOFF_MS = int(CUTOFF.timestamp() * 1000)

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


def stats(values: list[float], digits: int = 2) -> dict:
    """Summarise a sample with quantiles that survive small n."""
    if not values:
        return {"n": 0}
    ordered = sorted(values)
    n = len(ordered)
    quantile = lambda q: ordered[int(q * (n - 1))]  # noqa: E731
    out = {
        "n": n,
        "mean": round(statistics.fmean(ordered), digits),
        "median": round(statistics.median(ordered), digits),
        "max": round(max(ordered), digits),
    }
    if n >= 10:
        out.update(
            p10=round(quantile(0.10), digits),
            p25=round(quantile(0.25), digits),
            p75=round(quantile(0.75), digits),
            p90=round(quantile(0.90), digits),
        )
    return out


def token_counts(data: dict) -> tuple[int, int, int, int]:
    """Return (prompt, uncached input, cache read, output) for one message."""
    tokens = data.get("tokens") or {}
    cache = tokens.get("cache") or {}
    uncached = int(tokens.get("input") or 0)
    cached = int(cache.get("read") or 0)
    output = int(tokens.get("output") or 0)
    return uncached + cached, uncached, cached, output


def read_steps(path: str) -> list[dict]:
    """Read assistant and compaction steps for one database, in order."""
    try:
        connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    except sqlite3.Error:
        return []
    try:
        rows = connection.execute(
            "select session_id, seq, time_created, type, data from session_message"
            " where type in ('assistant','compaction') order by session_id, seq"
        ).fetchall()
    except sqlite3.Error:
        rows = []
    finally:
        connection.close()

    rows = [row for row in rows if row[2] is None or row[2] < CUTOFF_MS]
    sessions: list[dict] = []
    current = None
    for session_id, _seq, created, kind, data in rows:
        if current is None or current["session_id"] != session_id:
            current = {"session_id": session_id, "steps": []}
            sessions.append(current)
        if isinstance(data, bytes):
            data = data.decode("utf-8", "replace")
        try:
            payload = json.loads(data)
        except json.JSONDecodeError:
            continue
        if kind == "assistant":
            prompt, uncached, cached, output = token_counts(payload)
            if prompt > 0:
                current["steps"].append(
                    {
                        "kind": "request",
                        "time": created,
                        "prompt": prompt,
                        "input": uncached,
                        "cached": cached,
                        "output": output,
                    }
                )
        else:
            current["steps"].append({"kind": "compaction", "time": created})
    return sessions


def segment_requests(steps: list[dict]) -> list[list[dict]]:
    """Split one session's requests at compaction events."""
    segments: list[list[dict]] = []
    current: list[dict] = []
    for step in steps:
        if step["kind"] == "compaction":
            if current:
                segments.append(current)
                current = []
        else:
            current.append(step)
    if current:
        segments.append(current)
    return segments


def segments_of(sessions: list[dict]) -> tuple[list[list[dict]], list[str]]:
    """Return every non-trivial segment and where it started.

    A segment is ``session_start`` for the first window of a session and
    ``after_compaction`` for later windows. The two differ in cache behaviour
    because a started session pays for a fresh prompt while a compacted window
    starts from the summary at a much larger token level.
    """
    segments: list[list[dict]] = []
    origins: list[str] = []
    for session in sessions:
        for index, segment in enumerate(segment_requests(session["steps"])):
            if len(segment) >= 2:
                segments.append(segment)
                origins.append("session_start" if index == 0 else "after_compaction")
    return segments, origins


def linear_fit(segment: list[dict]) -> tuple[float, float]:
    """Return (r2, slope) of prompt tokens against request index."""
    prompts = [step["prompt"] for step in segment]
    n = len(prompts)
    mean_x = (n - 1) / 2
    mean_y = statistics.fmean(prompts)
    sxx = sum((x - mean_x) ** 2 for x in range(n))
    sxy = sum((x - mean_x) * (y - mean_y) for x, y in enumerate(prompts))
    slope = sxy / sxx
    intercept = mean_y - slope * mean_x
    residual = sum((y - (intercept + slope * x)) ** 2 for x, y in enumerate(prompts))
    total = sum((y - mean_y) ** 2 for y in prompts)
    return (1 - residual / total if total else 1.0), slope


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
                    f"{low}-{high}" if math.isfinite(high) else f"{low}+"
                    for low, high in AGE_BUCKETS
                    if low <= age <= high
                ),
                None,
            )
            if label:
                buckets[label].append(step)
    out = []
    for low, high in AGE_BUCKETS:
        label = f"{low}-{high}" if math.isfinite(high) else f"{low}+"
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
        label = f"{low}-{high}" if math.isfinite(high) else f"{low}+"
        out.append(
            {
                "prompt": label,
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
        label = f"{low}-{high}" if math.isfinite(high) else f"{low}+"
        out.append(
            {
                "prompt": label,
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
        label = f"{low}-{high}" if math.isfinite(high) else f"{low}+"
        out.append(
            {
                "gap_seconds": label,
                "n": len(rows),
                "hit_share": round(
                    sum(row["cached"] for row in rows)
                    / sum(row["prompt"] for row in rows),
                    4,
                ),
            }
        )
    return out


def main() -> None:
    """Scan session databases and write the calibration file."""
    sessions = []
    for path in DBS:
        sessions.extend(read_steps(path))
    segments, origins = segments_of(sessions)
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
            position_buckets[min(9, int(index * 10 / len(deltas)))].append(delta)

    daily: dict[dt.date, list[int]] = defaultdict(list)
    for segment in segments:
        prompts = [step["prompt"] for step in segment]
        for step, delta in zip(
            segment[1:], (b - a for a, b in zip(prompts, prompts[1:]))
        ):
            daily[
                dt.datetime.fromtimestamp(step["time"] / 1000, dt.timezone.utc).date()
            ].append(delta)
    daily_means = [
        statistics.fmean(values) for values in daily.values() if len(values) >= 20
    ]

    prompt_total = sum(row["prompt"] for row in requests)
    payload = {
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
        },
    }
    OUT.write_text(json.dumps(payload, indent=2) + "\n")
    print(f"wrote {OUT}")


if __name__ == "__main__":
    main()
