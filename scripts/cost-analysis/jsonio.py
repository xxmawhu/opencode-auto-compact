"""Serialise the study's JSON artefacts in the style the repository commits.

DESIGN BACKGROUND:
  Both artefacts are generated, committed and then read by people and by the
  cost model. The repository's Prettier hook rejects any JSON it would reformat,
  so the generator has to emit the same layout; otherwise every regeneration
  leaves a dirty working tree and the committed numbers stop matching the
  generator output.

DESIGN RATIONALE:
  Prettier's JSON layout has two shapes this writer reproduces: objects always
  expand one member per line, while an array of scalars is printed on one line
  when it fits inside the configured print width and expands otherwise. Arrays
  that hold objects or arrays always expand. Numbers keep the text Python
  produced except for exponent padding, which Prettier strips (``e-05`` becomes
  ``e-5``).

  The width test measures from the column where the array starts, because a long
  key pushes the array past the limit even when the array alone would fit. That
  is what keeps ``increment_by_position_decile`` expanded while short arrays
  under a short key stay inline.

  PRINT_WIDTH mirrors .prettierrc.json in this repository; changing the repo
  style means changing it here too, and the byte-for-byte check below catches a
  mismatch.

EVIDENCE:
  Verified byte-for-byte against ``prettier --write`` output for
  docs/cost-analysis/measurements.json and docs/cost-analysis/per-request.json.

DEPENDENCIES:
  Python standard library only.
"""

import json
import re

PRINT_WIDTH = 100  # .prettierrc.json
EXPONENT_LEADING_ZERO = re.compile(r"e([+-])0+(\d+)")


def _scalar(value: object) -> str:
    """Render one scalar as JSON text, with Prettier's exponent form."""
    return EXPONENT_LEADING_ZERO.sub(r"e\1\2", json.dumps(value))


def _is_scalar(value: object) -> bool:
    """Return whether a value renders on a single line by itself."""
    return not isinstance(value, (dict, list))


def _render(value: object, indent: int, column: int, out: list[str]) -> None:
    """Append ``value`` to ``out``, starting at ``column`` on the current line."""
    pad = " " * indent
    if isinstance(value, dict):
        if not value:
            out.append("{}")
            return
        out.append("{\n")
        items = list(value.items())
        for position, (key, item) in enumerate(items):
            key_prefix = f"{pad}  {json.dumps(key)}: "
            out.append(key_prefix)
            _render(item, indent + 2, len(key_prefix), out)
            out.append(",\n" if position < len(items) - 1 else "\n")
        out.append(f"{pad}}}")
        return
    if isinstance(value, list):
        if not value:
            out.append("[]")
            return
        if all(_is_scalar(item) for item in value):
            inline = "[" + ", ".join(_scalar(item) for item in value) + "]"
            if column + len(inline) <= PRINT_WIDTH:
                out.append(inline)
                return
            if all(isinstance(item, (int, float)) for item in value):
                # Prettier fills number arrays: as many entries per line as fit,
                # rather than one entry per line.
                out.append("[\n")
                fill = f"{pad}  "
                for position, item in enumerate(value):
                    piece = _scalar(item) + ("," if position < len(value) - 1 else "")
                    candidate = (
                        fill + piece if fill.endswith("  ") else f"{fill} {piece}"
                    )
                    if len(candidate) <= PRINT_WIDTH:
                        fill = candidate
                    else:
                        out.append(f"{fill}\n")
                        fill = f"{pad}  {piece}"
                out.append(f"{fill}\n{pad}]")
                return
        out.append("[\n")
        for position, item in enumerate(value):
            out.append(f"{pad}  ")
            _render(item, indent + 2, indent + 2, out)
            out.append(",\n" if position < len(value) - 1 else "\n")
        out.append(f"{pad}]")
        return
    out.append(_scalar(value))


def dumps(payload: dict) -> str:
    """Return ``payload`` as JSON text in Prettier's layout, newline-terminated."""
    out: list[str] = []
    _render(payload, 0, 0, out)
    return "".join(out) + "\n"
