"""Measure the cache-reset law after a compaction.

DESIGN BACKGROUND:
  A compaction replaces the conversation prefix, so the provider cache no
  longer holds the prompt. The first request afterwards is billed mostly at the
  uncached price and later requests recover reuse one prefix at a time. The
  cost study needs this shape as measured numbers, not a single hit share.

DESIGN RATIONALE:
  The reset is described three ways: an exact per-age profile for ages 1..10
  with the age 11+ steady baseline, a geometric decay fit of the excess
  uncached tokens above steady state, and a split by compaction reason. Excess
  uncached tokens are the quantity that the hit/miss price gap prices, so the
  same profile drives both the prose law and the cost decomposition in study.py.

  Compaction calls themselves are summarised here too: token-weighted hit
  share, the per-request tail, idle gaps before and after the call. That tail
  is what the warm/idle/cold compaction-cache sensitivity covers.

EVIDENCE:
  Inputs are the request and compaction records read by session_db.py; outputs
  are written into the ``cache.post_compaction`` table of
  docs/cost-analysis/measurements.json.

DEPENDENCIES:
  Python standard library only; sibling modules samples.py and session_db.py.
"""

import math
import statistics

from samples import stats

MAX_AGE = 10  # ages 1..10 are fitted; age 11+ is the steady baseline
POST_GAP_BUCKETS = [(0, 10), (10, 60), (60, math.inf)]


def _totals(rows: list[dict]) -> tuple[int, int, int]:
    """Return (prompt, cache-read, uncached) token totals for request rows."""
    return (
        sum(row["prompt"] for row in rows),
        sum(row["cached"] for row in rows),
        sum(row["input"] for row in rows),
    )


def _age_profile(segments: list[list[dict]]) -> list[dict]:
    """Token-weighted hit share and count dispersion at each age 1..10."""
    out = []
    for age in range(1, MAX_AGE + 1):
        rows = [segment[age - 1] for segment in segments if len(segment) >= age]
        if not rows:
            continue
        prompt, cached, uncached = _totals(rows)
        out.append(
            {
                "age": age,
                "n": len(rows),
                "prompt_tokens": prompt,
                "cache_read_tokens": cached,
                "uncached_tokens": uncached,
                "hit_share": round(cached / prompt, 4),
                "uncached_tokens_per_request": round(uncached / len(rows), 1),
                "request_hit_share": stats(
                    [row["cached"] / row["prompt"] for row in rows], 4
                ),
            }
        )
    return out


def _steady_profile(segments: list[list[dict]]) -> dict:
    """Steady baseline over age 11+ requests of after-compaction windows."""
    rows = [row for segment in segments for row in segment[MAX_AGE:]]
    if not rows:
        raise ValueError("no after-compaction requests at age 11+")
    prompt, cached, uncached = _totals(rows)
    return {
        "n": len(rows),
        "prompt_tokens": prompt,
        "cache_read_tokens": cached,
        "uncached_tokens": uncached,
        "hit_share": round(cached / prompt, 4),
        "uncached_tokens_per_request": round(uncached / len(rows), 1),
        "request_hit_share": stats([row["cached"] / row["prompt"] for row in rows], 4),
    }


def _fit_decay(profile: list[dict], steady_uncached: float) -> dict:
    """Fit U_k - U_inf = A * r**(k-1) by least squares on log excess."""
    excess = [row["uncached_tokens"] / row["n"] - steady_uncached for row in profile]
    points = [
        (row["age"] - 1, math.log(value))
        for row, value in zip(profile, excess)
        if value > 0
    ]
    if len(points) < 2:
        raise ValueError("need at least two positive excess ages for decay fit")
    mx = statistics.fmean(x for x, _ in points)
    my = statistics.fmean(y for _, y in points)
    sxx = sum((x - mx) ** 2 for x, _ in points)
    sxy = sum((x - mx) * (y - my) for x, y in points)
    slope = sxy / sxx
    if slope >= 0:
        raise ValueError(f"excess uncached tokens do not decay: slope={slope}")
    intercept = my - slope * mx
    ratio = math.exp(slope)
    residuals = [(y - (intercept + slope * x)) ** 2 for x, y in points]
    total = sum((y - my) ** 2 for _, y in points)
    cumulative = sum(excess)
    return {
        "model": "uncached_k - uncached_steady = amplitude * ratio ** (k - 1)",
        "fitted_ages": [
            row["age"]
            for row in profile
            if row["uncached_tokens"] / row["n"] - steady_uncached > 0
        ],
        "amplitude_tokens": round(math.exp(intercept), 1),
        "decay_ratio": round(ratio, 4),
        "half_life_requests": round(math.log(2) / -slope, 2),
        "r2": round(1 - sum(residuals) / total, 4),
        "first_request_excess_uncached_tokens": round(excess[0], 1),
        "cumulative_excess_uncached_tokens": round(cumulative, 1),
        "first_request_share_of_excess_pct": round(excess[0] / cumulative * 100, 1),
    }


def _group_summary(segments: list[list[dict]], steady_uncached: float) -> dict:
    """First-request and cumulative excess relative to a shared steady baseline."""
    if not segments:
        return {"segments": 0}
    first = [segment[0] for segment in segments]
    prompt, cached, uncached = _totals(first)
    excess = 0.0
    for age in range(1, MAX_AGE + 1):
        rows = [segment[age - 1] for segment in segments if len(segment) >= age]
        if rows:
            excess += sum(row["input"] for row in rows) / len(rows) - steady_uncached
    return {
        "segments": len(segments),
        "first_request": {
            "n": len(first),
            "prompt_tokens": prompt,
            "cache_read_tokens": cached,
            "uncached_tokens": uncached,
            "hit_share": round(cached / prompt, 4),
            "uncached_tokens_per_request": round(uncached / len(first), 1),
        },
        "cumulative_excess_uncached_tokens": round(excess, 1),
    }


def _compaction_events(sessions: list[dict]) -> list[dict]:
    """Collect completed compaction calls with adjacent-request gaps."""
    events = []
    for session in sessions:
        steps = session["steps"]
        for index, step in enumerate(steps):
            if step["kind"] != "compaction":
                continue
            if step.get("status") not in (None, "completed"):
                continue
            if step["prompt"] <= 0:
                raise ValueError("compaction step is missing token counters")
            previous = next(
                (
                    steps[j]
                    for j in range(index - 1, -1, -1)
                    if steps[j]["kind"] == "request"
                ),
                None,
            )
            following_index = next(
                (
                    j
                    for j in range(index + 1, len(steps))
                    if steps[j]["kind"] == "request"
                ),
                None,
            )
            following = steps[following_index] if following_index is not None else None
            has_second = (
                following_index is not None
                and following_index + 1 < len(steps)
                and steps[following_index + 1]["kind"] == "request"
            )
            events.append(
                {
                    "prompt": step["prompt"],
                    "cached": step["cached"],
                    "output": step["output"],
                    "reason": step.get("reason"),
                    "hit": step["cached"] / step["prompt"],
                    "pre_gap": (step["time"] - previous["time"]) / 1000
                    if previous
                    else None,
                    "post_gap": (following["time"] - step["time"]) / 1000
                    if following
                    else None,
                    "next": following,
                    "has_second": has_second,
                }
            )
    return events


def _compaction_summary(events: list[dict]) -> dict:
    """Summarise compaction call cache reuse and idle gaps."""
    if not events:
        raise ValueError("no completed compaction events in sample")
    reasons: dict[str, int] = {}
    for event in events:
        key = str(event["reason"])
        reasons[key] = reasons.get(key, 0) + 1
    by_reason = {}
    for reason in sorted(reasons):
        group = [event for event in events if str(event["reason"]) == reason]
        by_reason[reason] = {
            "n": len(group),
            "hit_share": round(
                sum(event["cached"] for event in group)
                / sum(event["prompt"] for event in group),
                4,
            ),
            "hit_share_per_request": stats([event["hit"] for event in group], 4),
        }
    pre_gaps = [event["pre_gap"] for event in events if event["pre_gap"] is not None]
    post_gaps = [event["post_gap"] for event in events if event["post_gap"] is not None]
    return {
        "n": len(events),
        "reasons": reasons,
        "hit_share": round(
            sum(event["cached"] for event in events)
            / sum(event["prompt"] for event in events),
            4,
        ),
        "hit_share_per_request": stats([event["hit"] for event in events], 4),
        "prompt_tokens_per_event": stats([event["prompt"] for event in events], 0),
        "output_tokens_per_event": stats([event["output"] for event in events], 0),
        "pre_gap_seconds": stats(pre_gaps, 2),
        "post_gap_seconds": stats(post_gaps, 3),
        "by_reason": by_reason,
    }


def _first_request_by_post_gap(events: list[dict]) -> list[dict]:
    """First post-compaction request hit share grouped by idle gap."""
    rows = [
        event
        for event in events
        if event["has_second"]
        and event["next"] is not None
        and event["post_gap"] is not None
    ]
    out = []
    for low, high in POST_GAP_BUCKETS:
        bucket = [event for event in rows if low <= event["post_gap"] < high]
        if not bucket:
            continue
        prompt, cached, uncached = _totals([event["next"] for event in bucket])
        label = f"{low}-{high}" if math.isfinite(high) else f"{low}+"
        out.append(
            {
                "gap_seconds": label,
                "n": len(bucket),
                "prompt_tokens": prompt,
                "cache_read_tokens": cached,
                "uncached_tokens": uncached,
                "hit_share": round(cached / prompt, 4),
            }
        )
    return out


def build_post_compaction(sessions: list[dict], labelled: list[dict]) -> dict:
    """Build the ``cache.post_compaction`` table of measurements.json."""
    labelled_after = [row for row in labelled if row["origin"] == "after_compaction"]
    segments = [row["segment"] for row in labelled_after]
    if not segments:
        raise ValueError("no post-compaction segments in sample")
    steady = _steady_profile(segments)
    steady_uncached = steady["uncached_tokens"] / steady["n"]
    profile = _age_profile(segments)
    fit = _fit_decay(profile, steady_uncached)
    by_reason = {}
    reasons = sorted(
        {
            row["reason"] if row["reason"] is not None else "unknown"
            for row in labelled_after
        }
    )
    for reason in reasons:
        group = [
            row["segment"]
            for row in labelled_after
            if (row["reason"] if row["reason"] is not None else "unknown") == reason
        ]
        by_reason[str(reason)] = _group_summary(group, steady_uncached)
    events = _compaction_events(sessions)
    return {
        "compaction_calls": _compaction_summary(events),
        "age_profile": profile,
        "steady_age_11_plus": steady,
        "recovery_fit": fit,
        "by_reason": by_reason,
        "first_request_by_post_gap": _first_request_by_post_gap(events),
    }
