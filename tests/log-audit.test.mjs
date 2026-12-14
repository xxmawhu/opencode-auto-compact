import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

import {
  classifyLine,
  normalizeSignature,
  signatureOf,
  dayKey,
  projectRootOf,
  parseLeadingTimestamp,
  parseJsonTimestamp,
  discoverLogDirs,
  collectLogFiles,
  isArchiveFileName,
  scanFile,
  diffProjectCounts,
  findUntriagedProjects,
  summarizePendingIssues,
  normalizeProjectName,
  renderCoverageGaps,
  monitoringProgress,
  summarizePersistentSignatures,
  renderPersistentSignatures,
  mergeSignatureDays,
  run,
  isVanishedDirError,
  displayProject,
  isDigestArchived,
} from "../scripts/audit-ai-logs.mjs";

test("classifyLine flags real error shapes", () => {
  const errors = [
    "2026-11-19 01:02:03 [ERROR] load failed: missing column",
    "ERROR: connection refused",
    '{"level":"fatal","msg":"disk full"}',
    '{"level":"error","msg":"disk full"}',
    "ts=2026-11-19 level=error msg=boom",
    "Traceback (most recent call last):",
    "FileNotFoundError: [Errno 2] No such file or directory: 'x.csv'",
    "KeyError: 'trade_date'",
    "ValueError: invalid literal for int()",
    "panic: runtime error: index out of range",
    "UnhandledPromiseRejection: TypeError: x is not a function",
    "Error: connect ECONNREFUSED 127.0.0.1:443",
  ];
  for (const line of errors) assert.equal(classifyLine(line), "error", `expected error: ${line}`);
});

test("classifyLine sees through ANSI colour when the line declares its own level", () => {
  // restart.sh wraps replayed records in colour: the outer level is INFO and
  // the inner [ERROR] is an 11-18 line being echoed on 11-19.
  assert.equal(
    classifyLine(
      "\x1b[0;32m[2026-11-19 08:02:24] [INFO]   [2026-11-18 11:47:39] [ERROR] [REAP-DUP-KILL] FAILED to kill pid=1\x1b[0m",
    ),
    null,
  );
  // Colouring must not hide a real failure: the declared level is still read.
  assert.equal(classifyLine("\x1b[0;31m[2026-11-19 08:02:24] [ERROR] load failed\x1b[0m"), "error");
  assert.equal(
    classifyLine("\x1b[1;33m2026-11-19 09:01:10 | ERROR    | disk_checker failed\x1b[0m"),
    "error",
  );
  assert.equal(classifyLine("\x1b[32m[INFO] done\x1b[0m"), null);
});

test("classifyLine does not treat prose, paths or warnings as errors", () => {
  const neutral = [
    "2026-11-18 00:05:06 | INFO | scanner: found AI project: /mnt/x/ana-daily-error/y",
    "248 |         # 故非 error 级真实故障，保留 warning 记录",
    '{"errors":0,"checked":120}',
    "[INFO] we find 0 error in today's batch",
  ];
  for (const line of neutral) assert.equal(classifyLine(line), null, `expected null: ${line}`);
  assert.equal(classifyLine("2026-11-18 05:28:29 [WARNING] failed to parse xrp-updown"), "warn");
});

test("classifyLine keeps warnings out of the error bucket", () => {
  assert.equal(classifyLine("2026-11-19 [WARN] retry 1/3 after timeout"), "warn");
  assert.equal(classifyLine("WARNING: deprecated config key"), "warn");
});

test("classifyLine drops counted-zero noise and code identifiers", () => {
  const noise = [
    "[INFO] we find 0 error in today's batch",
    '{"errors":0,"checked":120}',
    "no error detected in 42 shards",
    "error_count=0",
    "error_rate=0.0000",
    "error=null",
    "def parse_error(self, payload):",
    "function handleError(payload) {",
    "SIM105 Use `contextlib.suppress(OSError)` instead of `try`-`except`-`pass`",
  ];
  for (const line of noise) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  assert.equal(classifyLine(""), null);
  assert.equal(classifyLine("all good"), null);
});

test("classifyLine drops pass verdicts and zero counters", () => {
  const noise = [
    "[2026-11-19 06:20:42] [PASS] [stage:v1] round 1 无 LoadError、单激活、单次注入",
    '{"status": "PASS", "checks": [{"expected": "日志不含 ERROR 级别"}]}',
    "2026-11-19 02:30:04.435 +00:00 | INFO | __main__:main:591 - check done: ERROR 0 / WARN 0 / INFO 0",
    // Chinese summary labels sit between the keyword and the colon.
    "- ERROR 行: 0 条, 归组 0 类",
    "- ERROR 行数: 0",
    // Report banner that quotes the level it searched for (ana-daily-error).
    "--- MATCH lines WITHOUT 'ERROR' (旧探针盲区) ---",
  ];
  for (const line of noise) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  // Nonzero counters and real failures still count.
  assert.equal(classifyLine("check done: ERROR 3 / WARN 0 / INFO 0"), "error");
  // The same Chinese label with a nonzero count must not become noise.
  assert.equal(classifyLine("- ERROR 行: 3 条, 归组 1 类"), "error");
  assert.equal(
    classifyLine("[2026-11-19 06:16:49] [ERROR] [stage:verify-list] opencode debug info 执行失败"),
    "error",
  );
});

test("classifyLine does not count mentions of the level in outcome metadata", () => {
  // Each sample is a real line from this project's own logs (2026-11-19): the
  // verify scripts describe what they searched for, so the word ERROR there is
  // a noun, not a level. Counting it made the audit blame itself for the fixes
  // it verified.
  const metadata = [
    "target_head: 19beb97 fix(scan): 已知损坏基线消噪，命中只计数 + 新增逐条 ERROR（issue 8b932531）",
    "reason: 今日仍有 ERROR 命中（5xx=0, list_comments:569=1）",
    "reason: 修复后 16 个周期无新增 ERROR 且无人工步骤",
    "[2026-11-19T11:55:40Z] verdict=PASS zero new ERROR across cycles 11:45/11:50/11:55",
    // A systemd unit directive, not an exception class.
    "StandardError=append:/mnt/beegfs_data/usr/maxx/dev/live-ops/backup-shm-data/backup-shm-data/log/back-shm-data.log",
  ];
  // A report banner names the subject of the report, it is not a record:
  // the file it heads says "Total errors: 0" further down.
  metadata.push("LOG ERROR CHECK REPORT");
  for (const line of metadata) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  // An uppercase failure headline is still a failure, banner rule or not.
  assert.equal(classifyLine("FATAL ERROR"), "error");
  // The same words in a real failure still count.
  assert.equal(
    classifyLine("2026-11-19T08:45:32Z [ERROR] order_collector.hpp:222 GET /orders failed"),
    "error",
  );
  assert.equal(classifyLine("ERROR: pre-commit not found in PATH"), "error");
});

test("classifyLine drops records quoted inside an analysis report", () => {
  // Real sample from handle-log-error/ana-live-log-error (1 line/day): its INFO
  // preview pastes the log record it analyzed, including that record's level
  // column. The enclosing record is INFO, so the excerpt is not a failure now.
  const quoted = [
    "现象：2026-10-09 03:14:28.374 | ERROR | systemd_inspector.runner:run_check:78 - [backup_shm_data] set-systemd.py install failed: timeout (>900s)",
    "现象：2026-11-24 06:25:04.971 | ERROR | fetch_exchange_change_notice_api.fetch.okx:fetch_okx_report:102 - okx fetch degraded reason=ssr_script_missing",
  ];
  for (const line of quoted) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  // A real record that happens to mention the word in its body still counts.
  assert.equal(
    classifyLine("2026-11-24 06:25:04.971 | ERROR | __main__:run:316 - source degraded count=0"),
    "error",
  );
});

test("classifyLine drops report table rows and PASS outcome lines", () => {
  // Real samples from the 2026-11-20 13:00 audit run. Both are records about
  // outcomes or aggregates, and the exception/level word inside them is a
  // category label:
  //   spike/spike-event-census build-availability: 2 aggregate rows
  //   opencode-issue-trigger verify-issues-confirm: 3 outcome rows
  const noise = [
    "│ bybit    ┆ trade_read_error:ValueError ┆ 1398   ┆ 6         │",
    "│ trade ┆ binance  ┆ OSError ┆ 1       │",
    "├──────────┼───────────┤",
    "PASS: 只读配置目录失败时日志记录了 ERROR 原因",
    "PASS: 非法路径输入返回 ValueError 而非抛出",
  ];
  for (const line of noise) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  // A record that starts with a timestamp and uses ASCII pipes as its level
  // column is still a real failure record.
  assert.equal(
    classifyLine("2026-11-19 13:00:17.981 +00:00 | ERROR | __main__:check_doorbell:116 - STALE"),
    "error",
  );
  // A table header row alone must not hide a genuine comma-separated failure.
  assert.equal(classifyLine("row 3: ValueError: bad axis"), "error");
});

test("classifyLine drops passing pytest rows whose test name names an exception", () => {
  // Real sample from pylib/tool-box-951/toolbox/log/commit-hook.log (2026-11-26,
  // 4 rows/day): the test class `TestExtractFinalError` matched the
  // exception-class pattern, so four PASSING tests were reported as errors and
  // the project showed up in the digest with a false signature.
  const passing = [
    "tests/test_rclone_retry.py::TestExtractFinalError::test_empty_stderr_returns_empty PASSED [ 15%]",
    "tests/test_rclone_retry.py::TestExtractFinalError::test_filters_rclone_error_and_attempt_lines PASSED [ 16%]",
    "tests/test_rclone_retry.py::TestExtractFinalError::test_keeps_last_line_when_all_process_lines PASSED [ 17%]",
    "tests/test_rclone_retry.py::TestExtractFinalError::test_rsync_error_summary_kept PASSED [ 19%]",
    // Shapes without the trailing percentage, and the skipping outcomes.
    "tests/a.py::TestKeyError::test_lookup PASSED",
    "tests/test_set_systemd.py::TestPathUnitGenerator::test_watch SKIPPED [  5%]",
    "tests/a.py::ForbiddenErrorTest::test_x XPASS [ 7%]",
  ];
  for (const line of passing) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  // Failing rows keep counting: their traceback carries the exception class.
  assert.equal(
    classifyLine("tests/test_x.py::TestExtractFinalError::test_y FAILED [ 50%]"),
    "error",
  );
  assert.equal(classifyLine("ERROR tests/test_set_systemd.py"), "error");
  // Prose that merely ends in PASSED is untouched (no `::` node id).
  assert.equal(classifyLine("deploy finished: PASSED"), null);
});

test("classifyLine drops unittest success rows whose docstring names a level", () => {
  // Real samples from live-ops/monitor-funding-data/log/commit-hook.20261202.log
  // and publish-binary.20261202.log (2 rows each, 2026-12-02): unittest -v prints
  // the docstring first and the outcome last. Both docstrings name `ERROR` as the
  // behaviour under test, so the exception-class pattern counted passing tests as
  // failures and the project showed up with a false signature.
  const passing = [
    "unit 未注册（运维尚未 install）不得产生 ERROR 行，返回码仍为 1。 ... ok",
    "unit 已存在但没有 env-fingerprint 属真实缺陷，必须保留 ERROR。 ... ok",
    "test_x (test_set_systemd.VerifyUnitStateTest.test_x) ... skipped 'needs systemd'",
  ];
  for (const line of passing) assert.equal(classifyLine(line), null, `expected noise: ${line}`);
  // A failing unittest row keeps counting (its outcome token is not `ok`), and a
  // real record that merely ends in `... ok` still carries its declared level.
  assert.equal(classifyLine("test_x (t.C) ... FAIL"), null);
  assert.equal(classifyLine("[ERROR] stage failed ... ok"), "error");
  assert.equal(
    classifyLine("2026-12-03 03:48:03 | ERROR | test failed: verify_asset_parse"),
    "error",
  );
});

test("classifyLine judges structured records by declared level/status", () => {
  const pass = JSON.stringify({ status: "PASS", checks: [{ expected: "日志含 ERROR 级别" }] });
  assert.equal(classifyLine(pass), null);
  assert.equal(classifyLine(JSON.stringify({ status: "FAIL", checks: [] })), "error");
  assert.equal(classifyLine(JSON.stringify({ level: "error", msg: "boom" })), "error");
  assert.equal(classifyLine(JSON.stringify({ level: "info", msg: "ok" })), null);
});

test("classifyLine trusts the logged level column over the message body", () => {
  // log-daily-alter writes a config dump; the words are levels, the record is INFO.
  assert.equal(
    classifyLine(
      "2026-11-19 06:25:03.632 +00:00 | INFO     | __main__:main:889 - alert_levels: ['ERROR', 'WARNING', 'CRITICAL']",
    ),
    null,
  );
  assert.equal(
    classifyLine("2026-11-19 06:25:03.632 +00:00 | WARNING  | main:1 - retry after ERROR budget"),
    "warn",
  );
  assert.equal(
    classifyLine("2026-11-18 07:00:05.381 +00:00 | ERROR    | loader:133 - dropped 156 rows"),
    "error",
  );
  // Bracket-style loggers put the level in `[LEVEL]` right after the timestamp.
  assert.equal(classifyLine("[2026-11-19 06:47:49] [INFO] 窗口内无 ERROR"), null);
  assert.equal(classifyLine("[2026-11-19 06:16:49] [ERROR] load failed"), "error");
  assert.equal(classifyLine("[2026-11-19 06:16:49] [WARN] retry"), "warn");
  // Bare timestamp + lowercase level: the shape this project's own bash jobs
  // write. `[info]` must win over the word ERROR inside the message body
  // (2026-11-19 15:41 report counted 4 such lines as this project's errors).
  assert.equal(
    classifyLine(
      "2026-11-19T15:30:30Z [info] eb278787 target=polydata（门铃 STALE 致每 30 分钟 ERROR） status=doing",
    ),
    null,
  );
  assert.equal(
    classifyLine("2026-11-19T13:41:27Z [error] FAILED status unreachable for 18 of 47 issues"),
    "error",
  );
  assert.equal(classifyLine("2026-11-19T13:41:27Z [warning] retry after ERROR budget"), "warn");
});

test("parseJsonTimestamp reads the record timestamp for window filtering", () => {
  const old = '{"status": "FAIL", "timestamp": "2026-11-18T02:00:02.536018", "checks": []}';
  assert.equal(parseJsonTimestamp(old), Date.parse("2026-11-18T02:00:02.536"));
  assert.equal(parseJsonTimestamp('{"status": "PASS"}'), null);
  assert.equal(parseJsonTimestamp("not json"), null);
});

test("summarizePendingIssues sums today's error lines per filed issue", () => {
  const entries = [
    { id: "aaa", target: "poly", match: ["poly/poly-account-data"] },
    { id: "bbb", target: "listen", match: ["replay-tg-msg/listen_msg_from_tg"] },
    { id: "ccc", target: "gone", match: ["no/such-project"] },
  ];
  const projects = [
    { name: "poly/poly-account-data", errors: 368 },
    { name: "poly/poly-account-data/poly-account-data", errors: 56 },
    { name: "replay-tg-msg/listen_msg_from_tg", errors: 3 },
  ];
  const rows = summarizePendingIssues(entries, projects);
  assert.equal(rows[0].errors, 424);
  assert.deepEqual(rows[0].projects, [
    "poly/poly-account-data",
    "poly/poly-account-data/poly-account-data",
  ]);
  assert.equal(rows[1].errors, 3);
  // An issue whose target stopped logging reports zero instead of vanishing.
  assert.equal(rows[2].errors, 0);
  assert.deepEqual(summarizePendingIssues(null, projects), []);
  // A ledger match may be written with the audited-root prefix (`dev/qa/x`)
  // while the report prints the display name (`qa/x`). Comparing verbatim
  // reported 0 errors for a 502-line project, so both sides normalise.
  const prefixed = summarizePendingIssues(
    [{ id: "issue-1", target: "funding", status: "verifying", match: ["dev/qa/check-funding/x"] }],
    [{ name: "qa/check-funding/x", errors: 502 }],
  );
  assert.equal(prefixed.length, 1);
  assert.equal(prefixed[0].errors, 502, "root prefix in the ledger must still match");
  assert.equal(prefixed[0].status, "verifying", "status travels with the row");
  assert.equal(
    normalizeProjectName("dev/shell-tools/repo-updater (home)"),
    "shell-tools/repo-updater",
    "root prefix and home label are both display decorations",
  );
});

test("findUntriagedProjects flags projects missing from the triage ledger", () => {
  const ledger = [
    "| poly/poly-account-data | 779e6546812a | 真实缺陷 | issue | open |",
    "| qa/check-logroll/check-logroll | ed3948557957 | closed |",
  ].join("\n");
  assert.deepEqual(
    findUntriagedProjects(["poly/poly-account-data", "qa/check-logroll"], ledger),
    [],
  );
  assert.deepEqual(
    findUntriagedProjects(["poly/poly-account-data", "new-project/new-project"], ledger),
    ["new-project/new-project"],
  );
  assert.deepEqual(findUntriagedProjects(["x/y"], ""), ["x/y"]);
  // The report appends " (home)" to projects discovered under a user's home
  // directory. That suffix is a label, not a name: without stripping it the
  // same project is reported untriaged on every run.
  assert.deepEqual(
    findUntriagedProjects(
      ["poly/poly-account-data (home)", "shell-tools/repo-updater (home)"],
      "poly-account-data\nrepo-updater\n",
    ),
    [],
  );
  assert.deepEqual(
    findUntriagedProjects(["new-project/new-project (home)"], "poly-account-data\n"),
    ["new-project/new-project (home)"],
    "the original label is kept in the result so the digest stays readable",
  );
});

test("normalizeSignature collapses timestamps, ids and paths", () => {
  const a =
    "2026-11-19T01:02:03Z session ses_19cdc6c20ffeI2WuZ5rzKn47at failed to read /data/x/1.csv pid=4242 after 12 ms";
  const b =
    "2026-11-20T11:22:33Z session ses_aaaaaaaaaaaa failed to read /data/y/2.csv pid=9 after 7 ms";
  assert.equal(normalizeSignature(a), normalizeSignature(b));
  assert.ok(!normalizeSignature(a).includes("4242"));
});

test("signatureOf separates projects and root causes", () => {
  const line = "FileNotFoundError: missing config";
  assert.equal(signatureOf("/a", line), signatureOf("/a", line));
  assert.notEqual(signatureOf("/a", line), signatureOf("/b", line));
  assert.notEqual(signatureOf("/a", line), signatureOf("/a", "KeyError: missing config"));
});

test("dayKey uses local calendar day", () => {
  assert.equal(dayKey(new Date(2026, 10, 19, 23, 59, 59)), "20261119");
  assert.equal(dayKey(new Date(2026, 0, 1, 0, 0, 0)), "20260101");
});

test("projectRootOf stops at the project marker", () => {
  const marker = new Set(["/srv/p/memory/root.md", "/srv/p/.git"]);
  const exists = (p) => marker.has(p);
  assert.equal(projectRootOf("/srv/p/log", exists), "/srv/p");
  // No marker: fall back to the parent of the log dir.
  assert.equal(projectRootOf("/srv/plain/log", exists), "/srv/plain");
});

test("parseLeadingTimestamp reads common log prefixes", () => {
  const iso = parseLeadingTimestamp("2026-11-19T05:32:48.981Z [ERROR] boom");
  assert.equal(iso, Date.parse("2026-11-19T05:32:48.981"));
  assert.equal(
    parseLeadingTimestamp("2026-11-18 05:28:29,971 [WARNING] failed"),
    Date.parse("2026-11-18T05:28:29.971"),
  );
  assert.equal(
    parseLeadingTimestamp("[2026-11-19T02:00:41.383091Z] [ERROR] judge FAIL"),
    Date.parse("2026-11-19T02:00:41.383"),
  );
  assert.equal(
    parseLeadingTimestamp("2026-11-18 00:00:06.709 +00:00 | ERROR | dropped"),
    Date.parse("2026-11-18T00:00:06.709"),
  );
});

test("parseLeadingTimestamp reads shell date banners", () => {
  // Real shape: predict-1h-direction/scripts/retrain.sh stamps each attempt
  // with `date` output, so the traceback below it belongs to the banner time.
  assert.equal(
    parseLeadingTimestamp("[retrain] === Sat Nov 21 06:00:01 AM UTC 2026 ==="),
    Date.UTC(2026, 10, 21, 6, 0, 1),
  );
  assert.equal(
    parseLeadingTimestamp("[retrain] === Sat Nov 21 06:58:30 PM UTC 2026 ==="),
    Date.UTC(2026, 10, 21, 18, 58, 30),
  );
  assert.equal(
    parseLeadingTimestamp("[retrain] === Sat Nov 21 12:05:00 AM GMT 2026 ==="),
    Date.UTC(2026, 10, 21, 0, 5, 0),
  );
});

test("scanFile dates a traceback by the shell banner above it", async () => {
  const tmp = makeFixtureDir("audit-shell-banner");
  try {
    const dir = path.join(tmp, "log", "app");
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const since = Date.now() - 24 * 3600 * 1000;
    const stamp = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    const file = path.join(dir, "retrain.log");
    // The banner is far older than the window; the later loguru line is
    // current. The traceback between them must stay stale, not surfacing as a
    // fresh error on every run.
    await fs.promises.writeFile(
      file,
      [
        "[retrain] === Fri May  1 08:00:00 AM UTC 2026 ===",
        "Traceback (most recent call last):",
        "ModuleNotFoundError: No module named 'dill'",
        `${stamp(new Date(Date.now() - 60_000))} | INFO | retrain | completed successfully`,
        "",
      ].join("\n"),
    );
    const seen = [];
    const result = await scanFile(file, since, limits, (m) => seen.push(m.level));
    assert.deepEqual(seen, []);
    assert.equal(result.matches, 0);
    assert.equal(result.stale, 2);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("parseLeadingTimestamp returns null for continuation lines", () => {
  assert.equal(parseLeadingTimestamp("Traceback (most recent call last):"), null);
  assert.equal(parseLeadingTimestamp('  File "x.py", line 3, in <module>'), null);
  assert.equal(parseLeadingTimestamp(""), null);
});

// Fixtures must live inside the project (tests/.tmp-*): writing them to the
// system temp dir is forbidden, and a rejected fixture leaves no trace behind.
function makeFixtureDir(prefix) {
  const dirname = path.dirname(new URL(import.meta.url).pathname);
  return fs.mkdtempSync(path.join(dirname, `.tmp-${prefix}-`));
}

// Local-time stamp in the project log format. Fixtures that must fall inside the
// scan window use an offset from `Date.now()`; a hardcoded date silently falls
// out of the rolling 24h window and turns the assertion into a calendar test.
function localStamp(date) {
  const pad = (value) => String(value).padStart(2, "0");
  return (
    `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ` +
    `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
  );
}

test("discoverLogDirs reaches depth-6 project logs", async () => {
  const tmp = makeFixtureDir("audit-depth");
  try {
    const deep = path.join(tmp, "group", "repo", "proj", "proj2");
    await fs.promises.mkdir(path.join(deep, "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "group", "repo", "proj", "log"), { recursive: true });
    const found = discoverLogDirs(tmp, 6, new Set([".git"]), new Set(["scripts"]));
    assert.equal(found.length, 2, `expected 2 log dirs, got ${found.length}`);
    assert.ok(found.some((d) => d.endsWith(path.join("proj", "proj2", "log"))));
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("discoverLogDirs skips .local homes and scripts/log", async () => {
  const tmp = makeFixtureDir("audit-skip");
  try {
    const skipDirs = new Set([".local", ".git"]);
    const skipLogParents = new Set(["scripts"]);
    await fs.promises.mkdir(path.join(tmp, "acct", ".local", "share", "tool", "log"), {
      recursive: true,
    });
    await fs.promises.mkdir(path.join(tmp, "acct", ".local", "bin", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", "scripts", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", "log"), { recursive: true });
    const found = discoverLogDirs(tmp, 6, skipDirs, skipLogParents);
    assert.deepEqual(
      found.map((d) => path.relative(tmp, d)),
      [path.join("proj", "log")],
    );
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

// Test trees are not production logs. 2026-11-24: `tests/.tmp/log/` supplied 5
// of trade-rule-updater-2611's 14 "error" lines, so the test-log isolation that
// issue 7852625f asked for could never be verified as clean.
test("discoverLogDirs skips tests/ and per-test .tmp* scratch dirs", async () => {
  const tmp = makeFixtureDir("audit-skip-tests");
  try {
    await fs.promises.mkdir(path.join(tmp, "proj", "tests", ".tmp", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", "tests", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", ".tmp-suite", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", "log"), { recursive: true });
    const found = discoverLogDirs(tmp, 6, new Set(["test", "tests", ".git"]), new Set(["scripts"]));
    assert.deepEqual(
      found.map((d) => path.relative(tmp, d)),
      [path.join("proj", "log")],
      "only the project runtime log is audited",
    );
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

// Scratch harnesses print deliberate failures. 2026-12-03:
// `funding_rate_collector-2611/tmp/test-set-systemd-workdir/log` supplied both of
// the project's lines, because `skipLogSubdirs` only covered `log/tmp`, not
// `tmp/log`. Every `tmp`/`temp` parent found in that round was such a harness.
test("discoverLogDirs skips tmp/ and temp/ scratch trees", async () => {
  const tmp = makeFixtureDir("audit-skip-tmp");
  try {
    await fs.promises.mkdir(path.join(tmp, "proj", "tmp", "case", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", "temp", "case", "log"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "proj", "log"), { recursive: true });
    const found = discoverLogDirs(tmp, 6, new Set(["tmp", "temp", ".git"]), new Set(["scripts"]));
    assert.deepEqual(
      found.map((d) => path.relative(tmp, d)),
      [path.join("proj", "log")],
      "only the project runtime log is audited",
    );
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("collectLogFiles descends one level and skips archive subdirs", async () => {
  const tmp = makeFixtureDir("audit-nested");
  try {
    await fs.promises.mkdir(path.join(tmp, "log", "app"), { recursive: true });
    await fs.promises.mkdir(path.join(tmp, "log", "archive"), { recursive: true });
    await fs.promises.writeFile(path.join(tmp, "log", "direct.log"), "ERROR direct\n");
    await fs.promises.writeFile(path.join(tmp, "log", "app", "nested.log"), "ERROR nested\n");
    await fs.promises.writeFile(path.join(tmp, "log", "archive", "old.log"), "ERROR old\n");

    const collected = await collectLogFiles(path.join(tmp, "log"), 1, new Set(["archive"]));
    assert.deepEqual(collected.files.map((file) => path.relative(tmp, file)).sort(), [
      path.join("log", "app", "nested.log"),
      path.join("log", "direct.log"),
    ]);
    assert.deepEqual(collected.unreadableDirs, []);
    assert.deepEqual(collected.vanishedDirs, []);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile skips an undated archive copy but keeps a dated live log", async () => {
  const tmp = makeFixtureDir("audit-archive-file");
  try {
    const dir = path.join(tmp, "log", "check");
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const since = Date.now() - 24 * 3600 * 1000;

    // Real case: a verbatim copy of a previous day's crashes, left in the live
    // log directory. It has no timestamps, so counting it would re-report the
    // same stopped defect on every run and the project could never reach zero.
    const copy = path.join(dir, "cron.log.20261119_history_modules");
    await fs.promises.writeFile(
      copy,
      "Traceback (most recent call last):\nModuleNotFoundError: No module named 'loguru'\n",
    );
    const copied = await scanFile(copy, since, limits, () => {
      assert.fail("copied history must not be reported");
    });
    assert.equal(copied.skipped, "archive");
    assert.equal(copied.matches, 0);

    // Same archive-looking name, but the project logs live with timestamps:
    // `check-hft-restapi-history` writes exactly this shape every day.
    const live = path.join(dir, "check-history-contract-test.log");
    await fs.promises.writeFile(
      live,
      `${localStamp(new Date(Date.now() - 60 * 60 * 1000))} | ERROR    | contract mismatch\n`,
    );
    const seen = [];
    const liveResult = await scanFile(live, since, limits, (m) => seen.push(m.text));
    assert.equal(liveResult.matches, 1);
    assert.equal(seen.length, 1);

    // An undated file without an archive name is still counted: the project may
    // simply not stamp its logs, and hiding it would be a coverage blind spot.
    const undated = path.join(dir, "cron.log");
    await fs.promises.writeFile(undated, "Traceback (most recent call last):\nKeyError: 'x'\n");
    const undatedResult = await scanFile(undated, since, limits, () => {});
    assert.equal(undatedResult.matches, 2);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile dates an undated head block by the first timestamp", async () => {
  const tmp = makeFixtureDir("audit-head-block");
  try {
    const dir = path.join(tmp, "log", "qa");
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const since = Date.now() - 24 * 3600 * 1000;
    const head =
      "Traceback (most recent call last):\nModuleNotFoundError: No module named 'pandas'\n";
    const stamp = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;

    // Head block older than the first stamp: an append-only file starts with its
    // oldest content, so the block is history and must not be re-reported.
    const aged = path.join(dir, "cron.log");
    await fs.promises.writeFile(aged, `${head}2026-05-01 08:00:00 cron run start\n`);
    const agedResult = await scanFile(aged, since, limits, () => {
      assert.fail("an undated head older than the first stamp must not be reported");
    });
    assert.equal(agedResult.matches, 0);
    assert.equal(agedResult.stale, 2);

    // Same shape, but the first stamp is inside the window: the head belongs to
    // the current segment and must be counted.
    const fresh = path.join(dir, "cron.today.log");
    await fs.promises.writeFile(
      fresh,
      `${head}${stamp(new Date(Date.now() - 60_000))} cron run start\n`,
    );
    const seen = [];
    const freshResult = await scanFile(fresh, since, limits, (m) => seen.push(m.level));
    assert.equal(freshResult.matches, 2);
    assert.deepEqual(seen, ["error", "error"]);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile parks an oversized undated head until the first timestamp decides", async () => {
  const tmp = makeFixtureDir("audit-head-overflow");
  try {
    const dir = path.join(tmp, "log", "qa");
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const since = Date.now() - 24 * 3600 * 1000;
    const lines = [];
    // Real shape (check-funding_rate_api/log/qa/cron.log): 15488 undated lines,
    // 3872 of them `ModuleNotFoundError`, ahead of the first timestamp. Hitting
    // the per-file cap used to break the read loop before that timestamp, so the
    // whole stale head was counted as current — exactly 500 phantom error lines.
    for (let i = 0; i < 700; i += 1) {
      lines.push(
        i % 2 === 0
          ? "Traceback (most recent call last):"
          : "ModuleNotFoundError: No module named 'pandas'",
      );
    }
    const aged = path.join(dir, "cron.log");
    await fs.promises.writeFile(aged, `${lines.join("\n")}\n2026-05-01 08:00:00 cron run start\n`);
    const seen = [];
    const result = await scanFile(aged, since, limits, (m) => seen.push(m));
    assert.equal(seen.length, 0, "an oversized stale head must not be reported");
    assert.equal(result.matches, 0);
    assert.ok(result.stale >= limits.maxMatchesPerFile, "the parked head is counted as stale");
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile suppresses the frames of an Exception ignored guard", async () => {
  const tmp = makeFixtureDir("audit-exception-ignored");
  try {
    const dir = path.join(tmp, "log", "app");
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const since = Date.now() - 24 * 3600 * 1000;
    const stamp = localStamp(new Date(Date.now() - 60_000));
    const guard = [
      "Exception ignored in: <Finalize object, dead>",
      "Traceback (most recent call last):",
      '  File "/opt/miniconda3/lib/python3.12/multiprocessing/util.py", line 227, in __call__',
      "    res = self._callback(*self._args, **self._kwargs)",
      '  File "/opt/miniconda3/lib/python3.12/multiprocessing/synchronize.py", line 87, in _cleanup',
      "    sem_unlink(name)",
      "FileNotFoundError: [Errno 2] No such file or directory",
    ];
    // Real shape (spike/spike-event-liquidity-provision/log/train-full-portfolio.out):
    // a Pool shutdown prints six such guards, and the tail's FileNotFoundError
    // was counted as a failure every day.
    const file = path.join(dir, "train.out");
    await fs.promises.writeFile(
      file,
      `${guard.join("\n")}\n${stamp} INFO training finished\n` +
        `${stamp} ERROR real failure after the guard\n` +
        "Traceback (most recent call last):\nKeyError: 'trade_date'\n",
    );
    const seen = [];
    const result = await scanFile(file, since, limits, (m) => seen.push(m.text.trim()));
    // The guard contributes nothing; the ERROR record after it and its own
    // traceback still count, proving the suppression ends at a real record.
    assert.equal(result.matches, 3, "the guard block is dropped, the later failure is not");
    assert.deepEqual(seen, [
      `${stamp} ERROR real failure after the guard`,
      "Traceback (most recent call last):",
      "KeyError: 'trade_date'",
    ]);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile still caps a log that never stamps its lines", async () => {
  const tmp = makeFixtureDir("audit-head-undated");
  try {
    const dir = path.join(tmp, "log", "app");
    await fs.promises.mkdir(dir, { recursive: true });
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const file = path.join(dir, "app.log");
    // No timestamp anywhere: mtime is the only clock, and hiding the file would
    // be a coverage blind spot. The cap keeps memory bounded, so 500 is the
    // documented ceiling rather than a silent drop.
    await fs.promises.writeFile(
      file,
      `${Array.from({ length: 700 }, () => "ModuleNotFoundError: No module named 'x'").join("\n")}\n`,
    );
    const seen = [];
    const result = await scanFile(file, Date.now() - 24 * 3600 * 1000, limits, (m) => seen.push(m));
    assert.equal(seen.length, limits.maxMatchesPerFile);
    assert.equal(result.capped, true);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile keeps a traceback at its record's declared level", async () => {
  const tmp = makeFixtureDir("audit-traceback-level");
  try {
    const dir = path.join(tmp, "log", "cron");
    await fs.promises.mkdir(dir, { recursive: true });
    const when = localStamp(new Date(Date.now() - 60_000));
    const file = path.join(dir, "batch-update.log");
    // Real shape (repo-updater, 3 days of phantom errors): the warning record
    // announces a tolerated degradation and its traceback names the missing
    // module. The exception frame carries no level, so keyword matching alone
    // counted it as an error even though the record was warning-level.
    await fs.promises.writeFile(
      file,
      [
        `${when} | WARNING  | repo_api.notify:_send_via_tg_cli:95 - Degraded, tg_msg CLI fallback failed (1): Traceback (most recent call last):`,
        '  File "/mnt/beegfs_data/usr/maxx/dev/shell-tools/repo-updater/.local/bin/tg_msg", line 5, in <module>',
        "    from tgmsg.cli import main",
        "ModuleNotFoundError: No module named 'tgmsg'",
        `${when} | INFO     | replaying yesterday: Traceback (most recent call last):`,
        "ValueError: an old error being echoed",
        `${when} | ERROR    | real failure`,
        "Traceback (most recent call last):",
        '  File "/mnt/beegfs_data/usr/maxx/dev/project/main.py", line 1, in <module>',
        "KeyError: 'trade_date'",
        "",
        `${when} | ERROR    | later single-line failure`,
        "",
      ].join("\n"),
    );
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 500 };
    const errors = [];
    const warns = [];
    await scanFile(file, Date.now() - 24 * 3600 * 1000, limits, (m) => {
      if (m.level === "error") errors.push(m.text);
      else warns.push(m.text);
    });
    assert.equal(
      errors.length,
      4,
      "ERROR header, its Traceback banner, its exception frame, and the later failure",
    );
    assert.ok(errors.some((text) => text.includes("real failure")));
    assert.ok(errors.some((text) => text.includes("KeyError")));
    assert.ok(errors.some((text) => text.includes("later single-line failure")));
    assert.equal(warns.length, 2, "the warning header and its exception frame stay warnings");
    assert.ok(warns.some((text) => text.includes("Degraded")));
    assert.ok(warns.some((text) => text.includes("ModuleNotFoundError")));
    assert.ok(
      !errors.some((text) => text.includes("ValueError")),
      "an INFO replay's traceback is not a failure",
    );
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile does not let warnings consume the error cap", async () => {
  const tmp = makeFixtureDir("audit-warn-cap");
  try {
    const dir = path.join(tmp, "log");
    await fs.promises.mkdir(dir, { recursive: true });
    const stamp = (d) =>
      `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")} ` +
      `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}:${String(d.getSeconds()).padStart(2, "0")}`;
    const when = stamp(new Date(Date.now() - 60_000));
    const lines = [];
    // A chatty WARNING stream must not spend the buffered-match budget: the
    // error lines that follow are the ones the audit has to report.
    for (let i = 0; i < 700; i += 1) lines.push(`${when} | WARNING | degraded tick ${i}`);
    lines.push(`${when} | ERROR | first real failure`);
    lines.push(`${when} | ERROR | second real failure`);
    const file = path.join(dir, "busy.log");
    await fs.promises.writeFile(file, `${lines.join("\n")}\n`);

    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 5 };
    const errors = [];
    let warns = 0;
    const result = await scanFile(file, Date.now() - 24 * 3600 * 1000, limits, (m) => {
      if (m.level === "error") errors.push(m.text);
      else warns += 1;
    });
    assert.equal(errors.length, 2);
    assert.equal(warns, 700);
    assert.equal(result.capped, false);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile reads hourly and extensionless log names", async () => {
  const tmp = makeFixtureDir("audit-hourly-names");
  try {
    const dir = path.join(tmp, "log");
    await fs.promises.mkdir(dir, { recursive: true });
    const now = new Date(Date.now() - 60_000);
    const when =
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ` +
      `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 5 };
    // Projects rotate to an hour-suffixed name (`*.YYYYMMDDTHH.log`) or keep a
    // period-suffixed name with no extension (`*.YYYYMMDD`). The audit keys on
    // `log/` membership and mtime, so both must be read; a name filter would
    // silently drop a project's whole error stream.
    for (const name of ["daily.20261120T13.log", "daily.20261120"]) {
      const file = path.join(dir, name);
      await fs.promises.writeFile(file, `${when} | ERROR | budget exhausted on /home\n`);
      const seen = [];
      const result = await scanFile(file, Date.now() - 24 * 3600 * 1000, limits, (m) =>
        seen.push(m.level),
      );
      assert.deepEqual(seen, ["error"], name);
      assert.equal(result.skipped, undefined, name);
    }
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile skips documentation that quotes a defect class", async () => {
  const tmp = makeFixtureDir("audit-log-doc");
  try {
    const dir = path.join(tmp, "log");
    await fs.promises.mkdir(dir, { recursive: true });
    const now = new Date(Date.now() - 60_000);
    const when =
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ` +
      `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
    const limits = { maxFileBytes: 10 * 1024 * 1024, maxMatchesPerFile: 5 };
    // A review note keeps the wording it reviewed. Real sample
    // (qa/public-data/check-exists-kline/log/code_review_20261210.md): a table
    // row naming `ValueError` is a rule description, not a runtime record.
    const doc = path.join(dir, "code_review.md");
    await fs.promises.writeFile(
      doc,
      `${when} | 禁 try/except 吞异常 | 强制 | 入参校验走 require() fail-fast（抛 ValueError） |\n`,
    );
    const skippedSeen = [];
    const docResult = await scanFile(doc, Date.now() - 24 * 3600 * 1000, limits, (m) =>
      skippedSeen.push(m.level),
    );
    assert.deepEqual(skippedSeen, []);
    assert.equal(docResult.skipped, "doc");

    // Control: the same text in a real log still counts.
    const log = path.join(dir, "run.log");
    await fs.promises.writeFile(
      log,
      `${when} | ERROR | 入参校验走 require() fail-fast（抛 ValueError） |\n`,
    );
    const logSeen = [];
    const logResult = await scanFile(log, Date.now() - 24 * 3600 * 1000, limits, (m) =>
      logSeen.push(m.level),
    );
    assert.deepEqual(logSeen, ["error"]);
    assert.equal(logResult.skipped, undefined);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("scanFile tail-samples an oversized log instead of skipping it", async () => {
  const tmp = makeFixtureDir("audit-large-tail");
  try {
    const dir = path.join(tmp, "log");
    await fs.promises.mkdir(dir, { recursive: true });
    const pad = "x".repeat(200);
    const head = `2020-01-01 00:00:00 ERROR head-only stale record\n${Array.from(
      { length: 200 },
      (_, i) => `2020-01-01 00:00:0${i % 10} INFO filler ${pad}\n`,
    ).join("")}`;
    const now = new Date(Date.now() - 60_000);
    const when =
      `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, "0")}-${String(now.getDate()).padStart(2, "0")} ` +
      `${String(now.getHours()).padStart(2, "0")}:${String(now.getMinutes()).padStart(2, "0")}:${String(now.getSeconds()).padStart(2, "0")}`;
    const file = path.join(dir, "replay.big");
    await fs.promises.writeFile(file, `${head}${when} ERROR tail-only current record\n`);
    // Real sample (trader/hf-mk/log/hf-mk.2026121001, 675MB): above the size cap,
    // so skipping it hid hundreds of live runtime errors while the report showed
    // only the small build logs.
    const limits = { maxFileBytes: 4096, maxTailBytes: 4096, maxMatchesPerFile: 10 };
    const seen = [];
    const result = await scanFile(file, Date.now() - 3600 * 1000, limits, (m) => seen.push(m));
    assert.deepEqual(
      seen.map((m) => m.text.trim()),
      [`${when} ERROR tail-only current record`],
    );
    assert.equal(seen[0].truncated, true);
    assert.ok(result.truncated > 0);
    assert.equal(result.skipped, undefined);
  } finally {
    await fs.promises.rm(tmp, { recursive: true, force: true });
  }
});

test("isArchiveFileName only matches standalone archive tokens", () => {
  const archived = [
    "cron.log.20261119_history_modules",
    "app.history.log",
    "scan.archive.log",
    "run.rotated.log",
    "old.log",
    "config.bak",
  ];
  const live = [
    "cron.log",
    "cron.log.20261119",
    "check_20261119T10.log",
    "app.2026111910",
    "save.20261119",
    "gitlab-daemon.log",
    "history_data.log",
    "oldest.log",
  ];
  for (const name of archived) assert.equal(isArchiveFileName(name), true, name);
  for (const name of live) assert.equal(isArchiveFileName(name), false, name);
});

test("run() counts errors in a log subdirectory", async () => {
  const dirname = path.dirname(new URL(import.meta.url).pathname);
  const root = fs.mkdtempSync(path.join(dirname, ".tmp-nested-"));
  const opts = {
    roots: [path.join(root, "group", "proj")],
    auditDir: path.join(root, "audit"),
    issuesDir: path.join(root, "issues"),
    logDir: path.join(root, "runlog"),
    windowHours: 24,
    writeIssueDigest: false,
    now: new Date("2026-11-19T09:00:00Z"),
  };
  try {
    const logDir = path.join(root, "group", "proj", "log", "app");
    await fs.promises.mkdir(logDir, { recursive: true });
    await fs.promises.writeFile(
      path.join(logDir, "daemon.log"),
      "2026-11-19T08:00:00Z ERROR boom from nested dir\n",
    );
    const result = await run(opts);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].errors, 1);
    assert.ok(
      result.groups[0].samples[0].includes(path.join("log", "app", "daemon.log")),
      result.groups[0].samples[0],
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("run() collapses one record written to two sinks", async () => {
  const dirname = path.dirname(new URL(import.meta.url).pathname);
  const root = fs.mkdtempSync(path.join(dirname, ".tmp-multisink-"));
  const opts = {
    roots: [path.join(root, "group", "proj")],
    auditDir: path.join(root, "audit"),
    issuesDir: path.join(root, "issues"),
    logDir: path.join(root, "runlog"),
    windowHours: 24,
    writeIssueDigest: false,
    now: new Date("2026-11-19T09:00:00Z"),
  };
  try {
    const logDir = path.join(root, "group", "proj", "log");
    await fs.promises.mkdir(logDir, { recursive: true });
    // loguru writes the identical record to both sinks; counting each file
    // would double every error and inflate "errors remaining".
    const record = "2026-11-19T08:00:00Z | ERROR | daemon failed\n";
    await fs.promises.writeFile(path.join(logDir, "error_2026-11-19.log"), record);
    await fs.promises.writeFile(path.join(logDir, "task_2026-11-19.log"), record);
    // A second, genuinely distinct event must still be counted.
    await fs.promises.writeFile(
      path.join(logDir, "task_2026-11-19.log"),
      `${record}2026-11-19T08:05:00Z | ERROR | second failure\n`,
    );

    const result = await run(opts);
    assert.equal(result.groups.length, 1);
    assert.equal(result.groups[0].errors, 2);
    assert.equal(result.scan.duplicateMatches, 1);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("displayProject marks home directories instead of passing them off as projects", async () => {
  const dirname = path.dirname(new URL(import.meta.url).pathname);
  const root = fs.mkdtempSync(path.join(dirname, ".tmp-home-"));
  try {
    const home = path.join(root, "group", "owner");
    const checkout = path.join(home, "repo");
    await fs.promises.mkdir(checkout, { recursive: true });
    await fs.promises.writeFile(path.join(home, ".bashrc"), "# home\n");
    await fs.promises.mkdir(path.join(checkout, ".git"), { recursive: true });
    assert.equal(displayProject(home, [root]), "group/owner (home)");
    assert.equal(displayProject(checkout, [root]), "group/owner/repo");
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("diffProjectCounts reports eliminated, new and changed projects", () => {
  const rows = diffProjectCounts(
    { "a/proj": 10, "b/proj": 3, "c/proj": 1 },
    { "a/proj": 4, "b/proj": 3, "d/proj": 2 },
  );
  assert.deepEqual(
    rows.map((row) => [row.project, row.previous, row.current, row.delta]),
    [
      ["d/proj", 0, 2, 2],
      ["c/proj", 1, 0, -1],
      ["a/proj", 10, 4, -6],
    ].sort((x, y) => Math.abs(y[3]) - Math.abs(x[3]) || x[0].localeCompare(y[0])),
  );
  assert.deepEqual(diffProjectCounts({}, {}), []);
});

test("renderCoverageGaps surfaces unreadable log dirs and stays quiet otherwise", () => {
  assert.deepEqual(renderCoverageGaps(), []);
  assert.deepEqual(renderCoverageGaps([]), []);
  const lines = renderCoverageGaps(["/x/y/log"]);
  assert.equal(lines[0], "## Coverage gaps");
  assert.ok(lines.includes("- /x/y/log: not readable, errors in it are NOT audited"));
  // A dir that vanished mid-scan also leaves a hole, but for a different reason
  // (deleted or unmounted), so it gets its own wording rather than silence.
  const vanished = renderCoverageGaps([], ["/x/z/log"]);
  assert.ok(
    vanished.includes("- /x/z/log: disappeared during the scan, errors in it are NOT audited"),
  );
  assert.deepEqual(renderCoverageGaps([], []), []);
});

test("monitoringProgress separates monitored days from calendar days", () => {
  assert.deepEqual(
    monitoringProgress(["20261119"], "2026-11-19T05:37:44Z", new Date("2026-11-19T09:00:00Z")),
    { monitored: 1, elapsed: 1, target: 30 },
  );
  const gap = monitoringProgress(
    ["20261119"],
    "2026-11-19T05:37:44Z",
    new Date("2026-11-25T09:00:00Z"),
  );
  assert.equal(gap.monitored, 1);
  assert.equal(gap.elapsed, 7);
});

test("summarizePersistentSignatures keeps only signatures seen on 2+ days", () => {
  const sigs = {
    aaaa: { project: "p1", days: ["20261119"], count: 5, sample: "one day only" },
    bbbb: { project: "p2", days: ["20261118", "20261119"], count: 9, sample: "two days" },
    cccc: { project: "p3", days: ["20261116", "20261117", "20261119"], count: 2, sample: "three" },
  };
  const rows = summarizePersistentSignatures(sigs);
  assert.deepEqual(
    rows.map((r) => [r.id, r.daysSeen]),
    [
      ["cccc", 3],
      ["bbbb", 2],
    ],
  );
  assert.equal(rows[1].project, "p2");
  assert.equal(summarizePersistentSignatures({}, { minDays: 1 }).length, 0);
  assert.equal(summarizePersistentSignatures(sigs, { limit: 1 }).length, 1);
});

test("renderPersistentSignatures escapes pipes and renders nothing when empty", () => {
  assert.deepEqual(renderPersistentSignatures([]), []);
  const lines = renderPersistentSignatures(
    [
      {
        id: "bbbb",
        project: "/x/p2",
        daysSeen: 3,
        firstSeen: "2026-11-18T00:00:00Z",
        count: 9,
        sample: "a|b failed",
      },
    ],
    () => "p2",
  );
  assert.equal(lines[0], "## Not yet eliminated");
  assert.equal(lines[4], "| p2 | bbbb | 3 | 2026-11-18 | 9 | a\\|b failed |");
});

test("mergeSignatureDays accumulates distinct days and survives gaps", () => {
  assert.deepEqual(mergeSignatureDays(undefined, "20261119"), ["20261119"]);
  assert.deepEqual(mergeSignatureDays({ firstSeen: "2026-11-19T05:00:00Z" }, "20261119"), [
    "20261119",
  ]);
  assert.deepEqual(
    mergeSignatureDays(
      { days: ["20261119", "20261121"], firstSeen: "2026-11-19T05:00:00Z" },
      "20261122",
    ),
    ["20261119", "20261121", "20261122"],
  );
  // Same-day re-runs must not inflate the count.
  assert.deepEqual(mergeSignatureDays({ days: ["20261119"] }, "20261119"), ["20261119"]);
  // A legacy entry without `days` keeps the day it was first seen.
  assert.deepEqual(mergeSignatureDays({ firstSeen: "2026-11-18T23:00:00Z" }, "20261119"), [
    "20261118",
    "20261119",
  ]);
});

// End-to-end: the daily report is the evidence for both "errors are gone" and
// "days monitored", so the whole pipeline runs twice on fixtures — one day
test("run() two consecutive days: counts, day counter and persistence table", async () => {
  const dirname = path.dirname(new URL(import.meta.url).pathname);
  const root = fs.mkdtempSync(path.join(dirname, ".tmp-audit-e2e-"));
  const dayA = new Date(2026, 10, 19, 10, 0, 0);
  const dayB = new Date(2026, 10, 20, 10, 0, 0);
  const two = (n) => String(n).padStart(2, "0");
  const stamp = (d) =>
    `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}.000 +00:00`;
  const projectLog = path.join(root, "proj", "log");
  const opts = {
    roots: [root],
    auditDir: path.join(root, "audit"),
    issuesDir: path.join(root, "issues"),
    logDir: path.join(root, "log"),
    endTaskDir: path.join(root, "end_task"),
  };
  const writeDay = (when) => {
    const file = path.join(projectLog, "app.log");
    fs.mkdirSync(projectLog, { recursive: true });
    fs.writeFileSync(
      file,
      [
        `${stamp(when)} | ERROR    | mod:fn:1 - boom one`,
        `${stamp(when)} | INFO     | mod:fn:2 - steady`,
        "[PASS] all checks good, errors=0",
        `${stamp(new Date(2026, 9, 1, 10, 0, 0))} | ERROR    | mod:fn:3 - long gone`,
        "",
      ].join("\n"),
    );
    fs.utimesSync(file, when, when);
  };
  try {
    writeDay(dayA);
    const first = await run({ ...opts, now: dayA });
    assert.equal(first.groups.length, 1);
    assert.equal(first.groups[0].errors, 1, "only the in-window ERROR line counts");
    const reportA = fs.readFileSync(first.reportFile, "utf8");
    assert.match(reportA, /monitoring progress: 1\/30/);
    assert.match(reportA, /findings: error lines 1/);
    assert.equal(
      reportA.includes("## Not yet eliminated"),
      false,
      "one day cannot show persistence",
    );
    assert.equal(
      fs.existsSync(path.join(opts.issuesDir, `log-audit-${first.day}.md`)),
      true,
      `digest for ${first.day} expected in ${opts.issuesDir}`,
    );

    // Re-running the same day after the digest was triaged and archived must
    // not put it back: the to-do is done, and recreating it would re-triage
    // the same content while keeping `issues/` from reaching zero.
    const digestFile = path.join(opts.issuesDir, `log-audit-${first.day}.md`);
    const archiveDir = path.join(opts.endTaskDir, `${first.day}-log-audit-digest`);
    fs.mkdirSync(archiveDir, { recursive: true });
    fs.renameSync(digestFile, path.join(archiveDir, `log-audit-${first.day}.md`));
    await run({ ...opts, now: dayA });
    assert.equal(
      fs.existsSync(digestFile),
      false,
      "an archived digest must not be recreated by a later run of the same day",
    );

    writeDay(dayB);
    const second = await run({ ...opts, now: dayB });
    assert.equal(second.groups[0].errors, 1);
    const reportB = fs.readFileSync(second.reportFile, "utf8");
    assert.match(reportB, /monitoring progress: 2\/30/);
    assert.match(reportB, /## Change vs 20261119/);
    assert.match(reportB, /## Not yet eliminated/);
    assert.match(reportB, /boom one/);
    const sig = Object.values(second.state.signatures).find((s) => s.days?.length === 2);
    assert.ok(sig, "signature seen on both days records both days");
    assert.deepEqual(sig.days, ["20261119", "20261120"]);

    // The day-1 series feeds a 30-day trend; the same day was run twice above,
    // so an append-style history would report 2 rows for day A and double it.
    const findings = fs
      .readFileSync(path.join(opts.auditDir, "findings.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line));
    assert.equal(
      findings.filter((row) => row.day === first.day).length,
      1,
      "a repeated run of the same day must not add a second row",
    );
    assert.equal(
      findings.filter((row) => row.day === second.day).length,
      1,
      "the next day gets its own single row",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isVanishedDirError separates a removed dir from a protected one", () => {
  assert.equal(isVanishedDirError("ENOENT"), true);
  assert.equal(isVanishedDirError("EACCES"), false, "permission errors are real blind spots");
  assert.equal(isVanishedDirError("EPERM"), false);
  assert.equal(isVanishedDirError(undefined), false);
});

test("isDigestArchived only reports a digest once it sits in an archive folder", () => {
  const root = fs.mkdtempSync(path.join("tests", ".tmp-digest-"));
  try {
    fs.mkdirSync(path.join(root, "20260101-other"));
    fs.writeFileSync(path.join(root, "20260101-other", "something-else.md"), "");
    fs.writeFileSync(path.join(root, "log-audit-20260101.md"), "loose file is not an archive");
    assert.equal(isDigestArchived(root, "20260101"), false);
    assert.equal(
      isDigestArchived(root, "20260102"),
      false,
      "a missing archive folder means the digest was never triaged",
    );

    fs.mkdirSync(path.join(root, "20260102-log-audit-digest"));
    fs.writeFileSync(
      path.join(root, "20260102-log-audit-digest", "log-audit-20260102.md"),
      "| proj/alpha | 3 |\n",
    );
    assert.equal(isDigestArchived(root, "20260102"), true);
    assert.equal(
      isDigestArchived(root, "20260102", ["proj/alpha"]),
      true,
      "the archived digest already covers the only erroring project",
    );
    // A project that only starts failing in the afternoon appears in the 13:00
    // report alone; its triage to-do must still be filed that day.
    assert.equal(
      isDigestArchived(root, "20260102", ["proj/alpha", "proj/late-starter"]),
      false,
      "an archived digest that predates a newly failing project must not suppress it",
    );
    // The ` (home)` label is a display hint added later, and a log dir can move
    // a level without becoming a new project; neither may re-file the digest.
    assert.equal(
      isDigestArchived(root, "20260102", ["proj/alpha (home)"]),
      true,
      "a display label must not look like a new project",
    );
    assert.equal(
      isDigestArchived(path.join(root, "no-such-dir"), "20260102"),
      false,
      "an unreadable archive root must not claim the digest is done",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("isDigestArchived checks every same-day archive, not just the first one", () => {
  const root = fs.mkdtempSync(path.join("tests", ".tmp-digest-multi-"));
  try {
    // A morning digest archived before a project started failing at noon.
    fs.mkdirSync(path.join(root, "20260103-log-audit-triage"));
    fs.writeFileSync(
      path.join(root, "20260103-log-audit-triage", "log-audit-20260103.md"),
      "| proj/alpha | 3 |\n",
    );
    // The 13:00 recheck archive covers the newly failing project as well.
    fs.mkdirSync(path.join(root, "20260103-log-audit-recheck"));
    fs.writeFileSync(
      path.join(root, "20260103-log-audit-recheck", "log-audit-20260103.md"),
      "| proj/alpha | 3 |\n| proj/late-starter | 7 |\n",
    );
    assert.equal(
      isDigestArchived(root, "20260103", ["proj/alpha", "proj/late-starter"]),
      true,
      "a recheck archive covering every project closes the to-do even when the morning folder is listed first",
    );
    assert.equal(
      isDigestArchived(root, "20260103", ["proj/alpha", "proj/never-seen"]),
      false,
      "a project absent from every archive still re-opens the digest",
    );
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
