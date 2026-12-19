"""DeepSeek Flash prices and per-call cost formulas.

DESIGN BACKGROUND:
  Every cost in the study is one call priced by its prompt size, its cache hit
  share and its reply size. Keeping the formulas in one module means the chart,
  the sensitivity table and the prose in docs/cost-analysis.md are all derived
  from the same arithmetic.

DESIGN RATIONALE:
  The provider bills three token classes separately: cached input, uncached
  input and output. Peak and off-peak tariffs differ, so the model blends them
  by the measured share of requests that fall inside the peak windows instead
  of picking one tariff. `PRICE_OFFPEAK` and `PRICE_PEAK` are the published
  values; blending happens per study run.

EVIDENCE:
  Official pricing page https://api-docs.deepseek.com/quick_start/pricing,
  checked 2026-12-18. The USD per 1M token values are copied verbatim.

DEPENDENCIES:
  Python standard library only.
"""

from dataclasses import dataclass

IN_OUT_RATIO = 200  # prompt-to-reply ratio used by the study


@dataclass(frozen=True)
class Price:
    """One tariff: USD per 1M tokens for cached input, uncached input, output."""

    hit: float
    miss: float
    out: float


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
    """Input-token cost of one call at the given prompt size and hit share.

    Args:
        prompt: input plus cache-read tokens.
        price: tariff in USD per 1M tokens.
        hit_share: share of the prompt billed at the cached input price.

    Returns:
        Input cost in USD.
    """
    return prompt * (hit_share * price.hit + (1 - hit_share) * price.miss) / 1e6


def request_cost(prompt: float, price: Price, hit_share: float) -> float:
    """Full cost of a normal request: input plus the P/200 assistant reply."""
    return (
        input_cost(prompt, price, hit_share) + prompt / IN_OUT_RATIO * price.out / 1e6
    )
