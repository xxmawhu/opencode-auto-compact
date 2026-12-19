#!/usr/bin/env python3
"""Entry point for the cost study.

DESIGN RATIONALE:
  Produces docs/cost-analysis/per-request.json and the single-line chart from
  the measured growth and cache tables. The arithmetic and the model inputs are
  in study.py, pricing.py, hits.py, trajectory.py and chart.py.

DEPENDENCIES:
  loguru; sibling module study.py.
"""

from study import main

if __name__ == "__main__":
    main()
