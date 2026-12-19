#!/usr/bin/env python3
"""Entry point for the session-database calibration scan.

DESIGN RATIONALE:
  The scan writes docs/cost-analysis/measurements.json, the measured growth and
  cache-reuse tables. The logic lives in scan.py so this file stays a thin
  entry; the snapshot cutoff and bucket definitions are documented there.

DEPENDENCIES:
  loguru; sibling module scan.py.
"""

from scan import main

if __name__ == "__main__":
    main()
