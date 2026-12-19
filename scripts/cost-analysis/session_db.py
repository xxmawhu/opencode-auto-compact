"""Read request steps out of OpenCode session databases.

DESIGN RATIONALE:
  Only the account's own databases are readable (other accounts' files are
  mode 0600 by design), so readability is checked up front and unreadable
  databases are skipped with an explicit log line. A readable database that
  fails to query or that holds a non-JSON message aborts the run: a partial
  sample would silently bias the calibration.

  A session is cut into segments at every compaction, because a compaction
  replaces the prompt and resets cache reuse; measuring a slope across that
  reset would mix two trajectories.

EVIDENCE:
  Session databases under ~/.local/share/opencode-workspaces are written by
  OpenCode itself; the scan reads `session_message` rows of type assistant and
  compaction only, and only their token counters and timestamps.

DEPENDENCIES:
  loguru, Python standard library only.
"""

import datetime as dt
import json
import os
import sqlite3

from loguru import logger

# The session databases keep growing while this study runs. A fixed snapshot
# cutoff keeps the committed calibration reproducible; advance it to refresh
# the study from newer sessions.
CUTOFF = dt.datetime(2026, 12, 19, 12, 6, tzinfo=dt.timezone.utc)
CUTOFF_MS = int(CUTOFF.timestamp() * 1000)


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
    if not os.access(path, os.R_OK):
        logger.info("skip unreadable session database: {}", path)
        return []

    connection = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        rows = connection.execute(
            "select session_id, seq, time_created, type, data from session_message"
            " where type in ('assistant','compaction') order by session_id, seq"
        ).fetchall()
    finally:
        connection.close()

    rows = [row for row in rows if row[2] is None or row[2] < CUTOFF_MS]
    sessions: list[dict] = []
    current: dict | None = None
    for session_id, _seq, created, kind, data in rows:
        if current is None or current["session_id"] != session_id:
            current = {"session_id": session_id, "steps": []}
            sessions.append(current)
        if isinstance(data, bytes):
            data = data.decode("utf-8", "replace")
        try:
            payload = json.loads(data)
        except json.JSONDecodeError as error:
            # A stored message that is not JSON means the database is corrupt;
            # log the offending row and abort instead of dropping it.
            logger.error(
                "invalid message payload: db={} session={} seq={} error={}",
                path,
                session_id,
                _seq,
                error,
            )
            raise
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
            prompt, uncached, cached, output = token_counts(payload)
            current["steps"].append(
                {
                    "kind": "compaction",
                    "time": created,
                    "prompt": prompt,
                    "input": uncached,
                    "cached": cached,
                    "output": output,
                    "reason": payload.get("reason"),
                    "status": payload.get("status"),
                }
            )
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


def labelled_segments(sessions: list[dict]) -> list[dict]:
    """Return every non-trivial segment with its origin and preceding reason.

    A segment is ``session_start`` for the first window of a session and
    ``after_compaction`` for later windows. Compaction events that leave no
    requests behind do not produce a segment, matching ``segment_requests``.
    The reason belongs to the compaction that opened the window: it is
    ``None`` for session starts and the recorded row reason otherwise.
    """
    labelled: list[dict] = []
    for session in sessions:
        index = 0
        current: list[dict] = []
        pending_reason: str | None = None
        for step in session["steps"]:
            if step["kind"] == "compaction":
                if current:
                    labelled.append(
                        {
                            "origin": (
                                "session_start" if index == 0 else "after_compaction"
                            ),
                            "reason": None if index == 0 else pending_reason,
                            "segment": current,
                        }
                    )
                    current = []
                    index += 1
                pending_reason = step.get("reason")
            else:
                current.append(step)
        if current:
            labelled.append(
                {
                    "origin": "session_start" if index == 0 else "after_compaction",
                    "reason": None if index == 0 else pending_reason,
                    "segment": current,
                }
            )
    return [row for row in labelled if len(row["segment"]) >= 2]
