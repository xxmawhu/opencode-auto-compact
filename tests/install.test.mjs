import assert from "node:assert/strict";
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { execFileSync, spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import { fileURLToPath, pathToFileURL } from "node:url";
import { join, resolve } from "node:path";
import test from "node:test";

import { COMPACT_THRESHOLD_TOKENS } from "../dist/constants.js";

const ROOT = resolve(fileURLToPath(new URL(".", import.meta.url)), "..");
const INSTALLER = join(ROOT, "install.sh");

// Every test runs a staged copy of the installer, never the checkout's own.
// install.sh logs to `<script dir>/log/install.<day>.log`, so a negative test
// that expects `die` would otherwise write an `[error]` line into the project's
// real install log and the daily log audit would report it as a live defect
// (observed on compute-server-98-7, log/install.20261118.log).
function sandbox() {
  const root = mkdtempSync(join(ROOT, "tests", ".tmp-install-"));
  const repo = join(root, "repo");
  const configDir = join(root, "config", "opencode");
  cpSync(INSTALLER, join(repo, "install.sh"));
  cpSync(join(ROOT, "install"), join(repo, "install"), { recursive: true });
  cpSync(join(ROOT, "dist"), join(repo, "dist"), { recursive: true });
  return { root, repo, configDir };
}

// Rewrites the staged build's fixed threshold so a reinstall produces a new
// build id. Both the old and the new literal derive from the live constant, so
// the test keeps working when the product threshold changes.
const ALTERNATE_THRESHOLD = COMPACT_THRESHOLD_TOKENS + 1_000;

function thresholdLiteral(value) {
  return value.toLocaleString("en-US").replaceAll(",", "_");
}

function rewriteThreshold(repo) {
  const filename = join(repo, "dist", "constants.js");
  const literal = thresholdLiteral(COMPACT_THRESHOLD_TOKENS);
  const alternate = thresholdLiteral(ALTERNATE_THRESHOLD);
  const text = readFileSync(filename, "utf8");
  assert.ok(text.includes(`= ${literal};`), "dist must carry the fixed threshold");
  const rebuilt = text.replace(`= ${literal};`, `= ${alternate};`);
  assert.ok(rebuilt.includes(`= ${alternate};`), "test build must carry a different threshold");
  writeFileSync(filename, rebuilt);
}

function run(args, repo, configDir) {
  return execFileSync("bash", [join(repo, "install.sh"), ...args], {
    cwd: repo,
    env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
    encoding: "utf8",
  });
}

function libRoot(configDir) {
  return join(configDir, "opencode-auto-compact-lib");
}

function installedBuildId(configDir) {
  return readFileSync(join(libRoot(configDir), "build-id"), "utf8").trim();
}

function installedLibDir(configDir) {
  return join(libRoot(configDir), `lib-${installedBuildId(configDir)}`);
}

// The live entry carries the build id in its file name so a host reload resolves
// a new ES module URL instead of the cached export of the previous entry.
function installedEntries(configDir) {
  const dir = join(configDir, "plugin");
  if (!existsSync(dir)) return [];
  return readdirSync(dir).filter((name) => /^opencode-auto-compact-[0-9a-f]{32}\.ts$/.test(name));
}

function installedEntry(configDir) {
  const names = installedEntries(configDir);
  assert.equal(names.length, 1, `expected exactly one content-addressed entry, got ${names}`);
  return join(configDir, "plugin", names[0]);
}

test("the single entry template default-exports the shared definition object", () => {
  const source = readFileSync(join(ROOT, "install", "opencode-auto-compact.ts"), "utf8");
  // opencode2 rejects a function default export with
  // SchemaError(Expected object at ["default"]), so the entry must re-export
  // the shared object rather than wrap it in a function.
  assert.match(source, /export default hybrid;/, "entry must re-export the hybrid object");
  assert.doesNotMatch(source, /export const Plugin/, "entry must not add function exports");
});

test("install.sh copies one entry and the shared library", () => {
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);

    const entry = installedEntry(configDir);
    // The shared library must stay outside `plugin/` and `plugins/`: opencode2
    // loads every first-level directory under those paths as a plugin entry.
    const root = libRoot(configDir);
    const lib = join(installedLibDir(configDir), "index.js");
    const libEntry = join(installedLibDir(configDir), "index.mjs");
    const pkg = join(installedLibDir(configDir), "package.json");
    const marker = join(root, "build-id");

    for (const file of [entry, lib, libEntry, pkg, marker]) {
      assert.ok(existsSync(file), `missing ${file}`);
      assert.equal(statSync(file).mode & 0o777, 0o644, `unexpected mode for ${file}`);
    }
    // The host may run as another account, so the library dirs must stay
    // world-traversable (mktemp -d + mv used to leave them at 0700).
    for (const dir of [root, installedLibDir(configDir)]) {
      assert.equal(statSync(dir).mode & 0o777, 0o755, `dir must be world-traversable: ${dir}`);
    }
    assert.equal(existsSync(join(configDir, "plugin", "opencode-auto-compact")), false);
    // Both host generations already load the `plugin/` entry, so the second
    // entry under `plugins/` must not be installed.
    assert.equal(existsSync(join(configDir, "plugins", "opencode-auto-compact.ts")), false);
    // The entry must resolve the content-addressed build directory at load time
    // instead of importing a fixed URL, otherwise the host module cache keeps
    // the previous constants.js after an install (issue 62deadaa).
    const entrySource = readFileSync(entry, "utf8");
    assert.match(entrySource, /opencode-auto-compact-lib/);
    assert.match(entrySource, /build-id/);
    assert.match(entrySource, /`lib-\$\{buildId\}`/);
    assert.match(entrySource, /\?v=\$\{buildId\}/);
    assert.match(readFileSync(marker, "utf8").trim(), /^[0-9a-f]{32}$/);
    // Contract R2 names index.mjs as the import target; it must re-export the
    // built ES module rather than duplicate the library.
    assert.match(readFileSync(libEntry, "utf8"), /export \{ default \} from "\.\/index\.js"/);
    assert.equal(JSON.parse(readFileSync(pkg, "utf8")).type, "module");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh removes a duplicate plugins/ entry left by an older install", () => {
  const { root, repo, configDir } = sandbox();
  try {
    const duplicate = join(configDir, "plugins", "opencode-auto-compact.ts");
    mkdirSync(join(configDir, "plugins"), { recursive: true });
    writeFileSync(duplicate, "export default {};\n");

    run([], repo, configDir);

    // Both hosts would load this file a second time after the canonical entry.
    assert.equal(existsSync(duplicate), false, `duplicate entry not removed: ${duplicate}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh fails when the scan dirs keep more than one entry", () => {
  const { root, repo, configDir } = sandbox();
  try {
    const stray = join(configDir, "plugins", "opencode-auto-compact-extra.ts");
    mkdirSync(join(configDir, "plugins"), { recursive: true });
    writeFileSync(stray, "export default {};\n");

    let output = "";
    try {
      run([], repo, configDir);
    } catch (error) {
      output = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    }
    assert.match(
      output,
      /expected exactly 1 plugin entry/,
      "a second entry in the scan dirs must fail the install",
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh is idempotent and keeps timestamps when content is unchanged", async () => {
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);
    const libDir = installedLibDir(configDir);
    const files = [
      installedEntry(configDir),
      join(libDir, "index.js"),
      join(libDir, "index.mjs"),
      join(libDir, "package.json"),
      join(libRoot(configDir), "build-id"),
    ];
    const before = files.map((file) => statSync(file).mtimeMs);
    // Contract R6: unchanged content must not look like a new deployment.
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    run([], repo, configDir);
    const after = files.map((file) => statSync(file).mtimeMs);
    assert.deepEqual(after, before, "a repeated install must keep file timestamps");
    for (const file of files) assert.ok(existsSync(file), `missing ${file}`);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh treats a read-only config dir with current content as a no-op", async () => {
  // A platform-owned config dir is not writable by the plugin account. When the
  // deployed copy already equals this checkout there is nothing to do, so the
  // run must succeed without touching timestamps.
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);
    const files = [
      installedEntry(configDir),
      join(installedLibDir(configDir), "index.js"),
      join(installedLibDir(configDir), "package.json"),
      join(libRoot(configDir), "build-id"),
    ];
    const before = files.map((file) => statSync(file).mtimeMs);
    chmodSync(configDir, 0o555);
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    const result = spawnSync("bash", [join(repo, "install.sh")], {
      cwd: repo,
      env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, `install failed: ${result.stderr}`);
    assert.match(result.stdout, /not writable .*installed content already current/);
    assert.deepEqual(
      files.map((file) => statSync(file).mtimeMs),
      before,
      "a no-op deployment must keep file timestamps",
    );
  } finally {
    chmodSync(configDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh fails closed when the config dir is read-only and content is stale", () => {
  // Reporting success here would leave the host on an older build, so the
  // installer must fail and name the account that owns the target.
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);
    const libIndex = join(installedLibDir(configDir), "index.js");
    writeFileSync(libIndex, "// stale build\nexport default {};\n");
    chmodSync(configDir, 0o555);

    const result = spawnSync("bash", [join(repo, "install.sh")], {
      cwd: repo,
      env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
      encoding: "utf8",
    });

    assert.notEqual(result.status, 0, "a stale read-only target must fail");
    const output = `${result.stdout}${result.stderr}`;
    assert.match(output, /not writable/);
    assert.match(output, /differs from this checkout/);
  } finally {
    chmodSync(configDir, 0o755);
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh repairs a stale library dir that is not world-traversable", () => {
  const { root, repo, configDir } = sandbox();
  try {
    const libDir = join(configDir, "opencode-auto-compact-lib");
    mkdirSync(libDir, { recursive: true });
    chmodSync(libDir, 0o700);

    run([], repo, configDir);

    assert.equal(statSync(libDir).mode & 0o777, 0o755);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh still installs when its own ./log/ is not writable", () => {
  // A shared checkout can carry a ./log/ owned by another account. `tee -a`
  // used to abort the whole install with EACCES there, so the line now falls
  // back to stderr and the install completes.
  const { root, repo, configDir } = sandbox();
  try {
    mkdirSync(join(repo, "log"), { recursive: true });
    chmodSync(join(repo, "log"), 0o500);

    const result = spawnSync("bash", [join(repo, "install.sh")], {
      cwd: repo,
      env: { ...process.env, OPENCODE_CONFIG_DIR: configDir },
      encoding: "utf8",
    });

    assert.equal(result.status, 0, `install failed: ${result.stderr}`);
    assert.ok(installedEntries(configDir).length === 1, "the entry must still be installed");
    assert.match(result.stderr, /\[info\] installed .*opencode-auto-compact-.*\.ts/);
    assert.deepEqual(
      readdirSync(join(repo, "log")),
      [],
      "an unwritable log dir must not receive a log file",
    );
  } finally {
    chmodSync(join(repo, "log"), 0o700);
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh removes every legacy scanned path", () => {
  const { root, repo, configDir } = sandbox();
  try {
    const legacyPaths = [
      join(configDir, "plugin", "opencode-auto-compact"),
      join(configDir, "plugin", "opencode-auto-compact-lib"),
      join(configDir, "plugins", "opencode-auto-compact"),
    ];
    for (const path of legacyPaths) mkdirSync(path, { recursive: true });

    run([], repo, configDir);

    // While these directories exist, opencode2 loads them as extra plugins.
    for (const path of legacyPaths) assert.equal(existsSync(path), false, `not removed: ${path}`);
    assert.equal(installedEntries(configDir).length, 1);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("install.sh --uninstall removes every installed file", () => {
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);
    const duplicate = join(configDir, "plugins", "opencode-auto-compact.ts");
    writeFileSync(duplicate, "export default {};\n");
    run(["--uninstall"], repo, configDir);
    assert.equal(installedEntries(configDir).length, 0);
    assert.equal(existsSync(duplicate), false);
    assert.equal(existsSync(join(configDir, "opencode-auto-compact-lib")), false);
    assert.equal(existsSync(join(configDir, "plugin", "opencode-auto-compact")), false);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Issue 62deadaa: the host keeps every ES module cached by resolved URL for the
// whole process, so a reload after an install re-ran the entry while still
// binding the first `constants.js` instance. install.sh now deploys each build
// into `lib-<build id>/` and the entry resolves that id at load time, so the
// same process sees the new threshold in a new URL graph.
test("a new install is visible to a host process that already cached the old build", async () => {
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);
    const firstId = installedBuildId(configDir);
    const firstLib = installedLibDir(configDir);
    const firstEntry = pathToFileURL(join(firstLib, "index.mjs")).href;

    // Three activations of the live build must report one stable value.
    for (let round = 0; round < 3; round += 1) {
      const mod = await import(firstEntry);
      assert.equal(mod.COMPACT_THRESHOLD_TOKENS, COMPACT_THRESHOLD_TOKENS, `round ${round}`);
    }

    // Deploy a build whose fixed threshold differs, as a real install would.
    rewriteThreshold(repo);
    run([], repo, configDir);

    const secondId = installedBuildId(configDir);
    assert.notEqual(secondId, firstId, "a changed library must get a new build id");
    // Only the live build stays on disk, so the address space cannot grow.
    const builds = readdirSync(libRoot(configDir)).filter((name) => name.startsWith("lib-"));
    assert.deepEqual(builds, [`lib-${secondId}`], "exactly one build dir may remain");

    const secondMod = await import(
      pathToFileURL(join(installedLibDir(configDir), "index.mjs")).href
    );
    assert.equal(secondMod.COMPACT_THRESHOLD_TOKENS, ALTERNATE_THRESHOLD);
    // The cached first module still answers with its own value: that is exactly
    // the stale state the entry now escapes by resolving a different URL.
    assert.equal((await import(firstEntry)).COMPACT_THRESHOLD_TOKENS, COMPACT_THRESHOLD_TOKENS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Reopened issue: content-addressing the library was not enough. The entry is
// an ES module too, so under a fixed name the host reload reused the cached
// entry export and its body (reading build-id, importing lib-<id>) never ran
// again. install.sh now names the entry `opencode-auto-compact-<build id>.ts`
// and removes the previous name, so a rescan yields a new URL to load.
test("a host reload resolves a new entry URL instead of the cached entry export", async () => {
  const { root, repo, configDir } = sandbox();
  try {
    run([], repo, configDir);
    const require = createRequire(import.meta.url);
    const ts = require("typescript");
    // The host loads the TypeScript entry directly; Node cannot, so the probe
    // transpiles the installed file to a sibling `.mjs` with the same basename.
    // The URL therefore changes exactly when the entry file name changes.
    // Probes live outside `plugin/`: a sibling `.mjs` would match the
    // single-entry scan (`<name>*`) and fail the next install. One level under
    // the config dir still resolves `../opencode-auto-compact-lib` correctly.
    const probeDir = join(configDir, "entry-probes");
    mkdirSync(probeDir, { recursive: true });
    const asModule = (entryTs) => {
      const probe = join(probeDir, entryTs.split("/").pop().replace(/\.ts$/, ".mjs"));
      writeFileSync(
        probe,
        ts.transpileModule(readFileSync(entryTs, "utf8"), {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: "opencode-auto-compact.ts",
        }).outputText,
      );
      return probe;
    };

    const firstEntry = installedEntry(configDir);
    const firstLib = installedLibDir(configDir);
    const firstProbe = asModule(firstEntry);
    // The host imports the entry once and keeps that module instance for the
    // life of the process, exactly as the reported host did.
    const cachedEntry = await import(pathToFileURL(firstProbe).href);
    const firstLibMod = await import(pathToFileURL(join(firstLib, "index.mjs")).href);
    assert.equal(cachedEntry.default, firstLibMod.default);

    rewriteThreshold(repo);
    run([], repo, configDir);

    const secondEntry = installedEntry(configDir);
    assert.notEqual(secondEntry, firstEntry, "the entry file name must change with the build id");
    assert.equal(existsSync(firstEntry), false, "the previous entry name must be removed");
    assert.equal(installedEntries(configDir).length, 1);

    // Same old URL after the install: still the cached export. That is the
    // stale state the host used to be stuck in.
    const staleEntry = await import(pathToFileURL(firstProbe).href);
    assert.equal(staleEntry.default, firstLibMod.default);
    assert.equal(
      (await import(pathToFileURL(join(firstLib, "index.mjs")).href)).COMPACT_THRESHOLD_TOKENS,
      COMPACT_THRESHOLD_TOKENS,
    );

    // The host rescans `plugin/`, imports the new name, and this time the entry
    // body runs again against the live build.
    const secondProbe = asModule(secondEntry);
    const freshEntry = await import(pathToFileURL(secondProbe).href);
    const secondLibMod = await import(
      pathToFileURL(join(installedLibDir(configDir), "index.mjs")).href
    );
    assert.equal(freshEntry.default, secondLibMod.default);
    assert.equal(secondLibMod.COMPACT_THRESHOLD_TOKENS, ALTERNATE_THRESHOLD);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// Loading the entry must never throw into the host. The entry is TypeScript
// because both host generations read it from `plugin/`, so the probe transpiles
// it the way the host loader does and imports the result from the installed
// location, which keeps `../opencode-auto-compact-lib` resolvable.
test("the installed entry loads the live build and degrades to an inert plugin", async () => {
  const { root, repo, configDir } = sandbox();
  const require = createRequire(import.meta.url);
  const ts = require("typescript");
  try {
    run([], repo, configDir);
    const probe = join(configDir, "plugin", "__entry_probe.mjs");
    const transpiled = ts.transpileModule(
      readFileSync(join(repo, "install", "opencode-auto-compact.ts"), "utf8"),
      {
        compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
        fileName: "opencode-auto-compact.ts",
      },
    ).outputText;
    writeFileSync(probe, transpiled);

    const live = await import(`${pathToFileURL(probe).href}?live`);
    const libDefault = (
      await import(pathToFileURL(join(installedLibDir(configDir), "index.mjs")).href)
    ).default;
    // Identity, not shape: an inert fallback is a distinct object with the same
    // members, so only identity proves the real library was imported.
    assert.equal(live.default, libDefault, "the entry must re-export the built hybrid object");
    for (const member of ["id", "setup", "server"]) {
      assert.equal(typeof live.default[member], member === "id" ? "string" : "function");
    }

    // Without a marker and without the pre-migration flat layout there is
    // nothing to import: the entry must still evaluate and keep the contract.
    rmSync(join(libRoot(configDir), "build-id"));
    const inert = await import(`${pathToFileURL(probe).href}?inert`);
    assert.notEqual(inert.default, libDefault);
    for (const member of ["id", "setup", "server"]) {
      assert.equal(typeof inert.default[member], member === "id" ? "string" : "function");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
