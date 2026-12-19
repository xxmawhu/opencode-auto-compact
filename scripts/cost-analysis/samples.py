"""Sample statistics used by the calibration scan.

DESIGN BACKGROUND:
  Growth per request is the single input that decides how quickly a
  conversation reaches a compaction threshold. It is read off the measured
  increments between consecutive prompts, so the scan needs a summary that
  stays honest about small samples.

DESIGN RATIONALE:
  Quantiles are taken by nearest rank on the sorted sample, which stays defined
  for the small per-segment samples this scan produces (n >= 10 required before
  p10..p90 are reported). The linear fit is the ordinary least squares fit of
  prompt tokens against request index inside one segment; its slope is what the
  cost model calls growth per request.

EVIDENCE:
  Consumers are the ``growth`` tables of docs/cost-analysis/measurements.json.

DEPENDENCIES:
  Python standard library only.
"""

import statistics
from collections.abc import Sequence


def stats(values: Sequence[float], digits: int = 2) -> dict:
    """Summarise a sample with quantiles that survive small n.

    Args:
        values: sample values.
        digits: decimal places kept in the result.

    Returns:
        JSON-shaped summary: n, mean, median, max, plus p10/p25/p75/p90 when
        the sample has at least ten values.
    """
    if not values:
        return {"n": 0}
    ordered = sorted(values)
    n = len(ordered)

    def quantile(q: float) -> float:
        return ordered[int(q * (n - 1))]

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
