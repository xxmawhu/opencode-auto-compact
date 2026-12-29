// Regression test for the duplicate-digest defect in check-issue-status.sh.
//
// A closed issue is "changed" forever by definition (`status != doing`), so the
// script rewrote a byte-identical digest on every single run. Observed
// 2026-11-19: the 15:30 rerun reproduced the already-archived 14:22 digest with
// 29 rows and 0 differing rows, meaning issues/ could never stay clean and each
// rerun looked like a fresh status transition.
//
// The fix compares the non-doing snapshot with audit/issue-status-snapshot.txt
// and stays silent when nothing moved. This test drives the real script through
// its documented RAISE_OVERRIDE hook (TEST-suffixed artifacts only), so the
// assertion covers the shipping code path rather than a reimplementation.
//
// Audit state (`audit/pending-issues.json`) is gitignored runtime data, so each
// test copies the scripts into a sandbox and provides its own ledger. Running
// against the checkout root made the suite pass locally only after the daily
// cron had created the ledger, and fail on a clean CI clone.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

const ROOT = path.resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const CHECK_SCRIPT = path.join(ROOT, "scripts", "check-issue-status.sh");
const CLEANUP_SCRIPT = path.join(ROOT, "scripts", "cleanup-test-artifacts.sh");
const OWNED_ID = "11111111-1111-4111-8111-111111111111";
const FORWARDED_ID = "4f646127-9a0f-4bbf-9bdf-186649d4d960";
const TOMBSTONED_ID = "22222222-2222-4222-8222-222222222222";
const stamp = spawnSync("date", ["+%Y%m%d"], { encoding: "utf8" }).stdout.trim();

function sandbox(prefix, { ledger } = {}) {
  const root = fs.mkdtempSync(path.join(ROOT, "tests", `.tmp-${prefix}-`));
  for (const dir of ["scripts", "audit", "issues", "log"]) {
    fs.mkdirSync(path.join(root, dir), { recursive: true });
  }
  for (const source of [CHECK_SCRIPT, CLEANUP_SCRIPT]) {
    const target = path.join(root, "scripts", path.basename(source));
    fs.copyFileSync(source, target);
    fs.chmodSync(target, 0o755);
  }
  if (ledger) {
    fs.writeFileSync(path.join(root, "audit", "pending-issues.json"), JSON.stringify(ledger));
  }
  return {
    root,
    checkScript: path.join(root, "scripts", "check-issue-status.sh"),
    cleanupScript: path.join(root, "scripts", "cleanup-test-artifacts.sh"),
    log: path.join(root, "log", `issue-status-test.${stamp}.log`),
    digest: path.join(root, "audit", `issue-status-change-TEST-${stamp}.md`),
    snapshot: path.join(root, "audit", "issue-status-snapshot-TEST.txt"),
  };
}

function writeStubStable(dir) {
  // Every UUID id reports `done`, so the change set is non-empty and the first
  // run has a digest to publish; the second run must then see no movement.
  // The stub also records its working directory: shard-issue derives the caller
  // project from cwd, and a cron run without a cd was denied for every id
  // (STATUS DENIED: caller .../scripts). Each query must run from the project root.
  const stub = path.join(dir, "shard-issue");
  fs.writeFileSync(
    stub,
    [
      "#!/bin/bash",
      'printf "%s\\n" "$PWD" >> "$STATUS_CWD_LOG"',
      `printf 'issue_id:         %s\\nstatus:           done\\nreplied_at:       2026-11-19T00:00:00Z\\n' "$2"`,
      "",
    ].join("\n"),
    { mode: 0o755 },
  );
  return stub;
}

function runScript(box, stub, cwdLog) {
  return spawnSync("bash", [box.checkScript], {
    encoding: "utf8",
    env: { ...process.env, RAISE_OVERRIDE: stub, STATUS_CWD_LOG: cwdLog },
  });
}

test("an unchanged status snapshot publishes no second digest", () => {
  const box = sandbox("issue-status", { ledger: [{ id: OWNED_ID, target: "fixture" }] });
  try {
    const stub = writeStubStable(box.root);
    const cwdLog = path.join(box.root, "stub-cwd.log");

    const first = runScript(box, stub, cwdLog);
    assert.equal(first.status, 0, first.stderr);
    const queriedFrom = fs.readFileSync(cwdLog, "utf8").trim().split("\n");
    assert.ok(queriedFrom.length > 0, "the stub records every status query");
    assert.deepEqual(
      [...new Set(queriedFrom)],
      [box.root],
      "every status query runs from the project root (shard-issue caller identity)",
    );
    assert.ok(fs.existsSync(box.digest), "first run publishes a digest");
    const digestBefore = fs.readFileSync(box.digest, "utf8");
    assert.ok(digestBefore.length > 0);
    // The TEST digest must not point at the production log: naming the wrong
    // file makes a stubbed statuses table look like a real transition.
    assert.match(digestBefore, new RegExp(`issue-status-test\\.${stamp}\\.log`));
    assert.doesNotMatch(digestBefore, new RegExp(`issue-status\\.${stamp}\\.log`));
    const logBefore = fs.readFileSync(box.log, "utf8");

    const second = runScript(box, stub, cwdLog);
    assert.equal(second.status, 0, second.stderr);
    const added = fs.readFileSync(box.log, "utf8").slice(logBefore.length);
    assert.match(added, /OK issue status snapshot unchanged/);
    assert.doesNotMatch(added, /CHANGED /, "no new change record");
    assert.equal(
      fs.readFileSync(box.digest, "utf8"),
      digestBefore,
      "digest is not rewritten when nothing moved",
    );
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

// Regression test for the daily self-audit error line
// `FAILED status unreachable for 1 of 63 issues: 4f646127-…` (2026-11-24).
//
// The ledger keeps forwarded issues: our project filed 8112bdcb and a forwarder
// copied it to hftapi/trade-rule-updater-2611 as 4f646127, so the record's
// sender is not this project. `shard-issue status` then answers "Permission
// denied: issue … is not related to caller project" — reproduced 3/3 by hand —
// while own issues answer normally. Counting that refusal as `unreachable`
// turned a permanent ownership fact into one error line on every cron run.
// The refusal must stay out of the change table and out of the error channel.
test("a forwarded issue the caller cannot read is skipped, not reported as unreachable", () => {
  const box = sandbox("issue-status-unowned", {
    ledger: [
      { id: OWNED_ID, target: "owned" },
      { id: FORWARDED_ID, target: "forwarded" },
    ],
  });
  try {
    const stub = path.join(box.root, "shard-issue");
    fs.writeFileSync(
      stub,
      [
        "#!/bin/bash",
        `if [[ "$2" == "${FORWARDED_ID}" ]]; then`,
        '  printf "❌ status failed: Permission denied: issue %s is not related to caller project\\n" "$2" >&2',
        "  exit 1",
        "fi",
        `printf 'issue_id:         %s\\nstatus:           done\\nreplied_at:       2026-11-19T00:00:00Z\\n' "$2"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const run = runScript(box, stub, path.join(box.root, "stub-cwd.log"));
    assert.equal(run.status, 0, run.stderr);

    const log = fs.readFileSync(box.log, "utf8");
    assert.doesNotMatch(log, /\[error\]/, "ownership refusal is not an error");
    assert.match(
      log,
      new RegExp(`skipped 1 forwarded issue\\(s\\) not owned by caller: ${FORWARDED_ID}`),
    );
    assert.match(log, new RegExp(`${FORWARDED_ID} .* status=unowned`));
    assert.ok(fs.existsSync(box.digest), "own issues still publish a digest");
    assert.doesNotMatch(fs.readFileSync(box.digest, "utf8"), new RegExp(FORWARDED_ID));
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

// Regression test for the daily self-audit error line
// `FAILED status unreachable for 92 of 100 issues` (2026-12-29 09:20).
//
// shard-issue tombstones terminal (done/closed) issues 30 days after their
// last update; `status` answers `Issue not found` with exit code 6 by design.
// The script used to classify only the caller-ownership refusal as permanent,
// so every retained ledger row older than the retention window was retried
// (2s sleep each, 3m11s total) and reported as a transport failure. A
// tombstoned row must be logged as info, skipped from the change table, and
// queried exactly once.
test("a tombstoned issue (exit 6) is skipped once, not reported as unreachable", () => {
  const box = sandbox("issue-status-tombstoned", {
    ledger: [
      { id: OWNED_ID, target: "owned" },
      { id: TOMBSTONED_ID, target: "tombstoned" },
    ],
  });
  try {
    const queryLog = path.join(box.root, "stub-queries.log");
    const stub = path.join(box.root, "shard-issue");
    fs.writeFileSync(
      stub,
      [
        "#!/bin/bash",
        `printf "%s\\n" "$2" >> "${queryLog}"`,
        `if [[ "$2" == "${TOMBSTONED_ID}" ]]; then`,
        '  printf "❌ status failed: Issue not found: %s\\n" "$2" >&2',
        "  exit 6",
        "fi",
        `printf 'issue_id:         %s\\nstatus:           done\\nreplied_at:       2026-11-19T00:00:00Z\\n' "$2"`,
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    const run = runScript(box, stub, path.join(box.root, "stub-cwd.log"));
    assert.equal(run.status, 0, run.stderr);

    const log = fs.readFileSync(box.log, "utf8");
    assert.doesNotMatch(log, /\[error\]/, "tombstone absence is not an error");
    assert.match(log, new RegExp(`${TOMBSTONED_ID} .* status=tombstoned`));
    assert.match(log, /skipped 1 tombstoned issue\(s\) absent from shard-issue/);
    assert.ok(fs.existsSync(box.digest), "retained issues still publish a digest");
    assert.doesNotMatch(fs.readFileSync(box.digest, "utf8"), new RegExp(TOMBSTONED_ID));

    const queries = fs
      .readFileSync(queryLog, "utf8")
      .trim()
      .split("\n")
      .filter((id) => id === TOMBSTONED_ID);
    assert.equal(queries.length, 1, "tombstoned query is not retried");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});

// A TEST digest lists real ledger ids with fabricated statuses, so a leftover
// from an interrupted test would be read by triage as a real transition. The
// sweep runs before every audit; this test proves it removes the lookalikes and
// records what it touched.
test("leftover TEST artifacts are swept and named in the log", () => {
  const box = sandbox("cleanup-test-artifacts");
  try {
    const cleanLog = path.join(box.root, "log", `cleanup-test-artifacts.${stamp}.log`);
    const fakeDigest = path.join(box.root, "issues", "issue-status-change-TEST-99999999.md");
    const fakeSnapshot = path.join(box.root, "audit", "issue-status-snapshot-TEST.txt");

    fs.writeFileSync(fakeDigest, "# issue 状态变化 99999999\n");
    fs.writeFileSync(fakeSnapshot, "| stale |\n");
    const first = spawnSync("bash", [box.cleanupScript], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    assert.equal(fs.existsSync(fakeDigest), false, "digest removed");
    assert.equal(fs.existsSync(fakeSnapshot), false, "snapshot removed");
    assert.match(
      fs.readFileSync(cleanLog, "utf8"),
      /remove 2 leftover TEST artifacts .*issue-status-change-TEST-99999999\.md/,
    );

    // Second run has nothing to sweep and must still succeed.
    const second = spawnSync("bash", [box.cleanupScript], { encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.match(fs.readFileSync(cleanLog, "utf8"), /no leftover TEST artifacts/);
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
});
